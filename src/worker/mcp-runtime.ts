import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Client, Tool } from '@modelcontextprotocol/client'
import type { CatalogEntry, FixedTool, McpSource as StdioSource, HttpSource, ServerSource as McpSource } from './catalog-types.ts'
import { hash, size } from './protocol.ts'
import { fitPngs, pngBlocks, type Png } from './images.ts'
import { stageAssets } from './catalog-assets.ts'

// Only these messages cross the process boundary. Server stderr, diagnostic
// replies, paths and SDK errors never become script diagnostics.
class McpError extends Error {
  code: string
  constructor(message: string, code = 'mcp_failed') {
    super(message)
    this.code = code
  }
}
const limit = 1024 * 1024
function checkSize(value: unknown) {
  const bytes = size(value)
  if (bytes > limit) throw new McpError('MCP data too large', 'too_large')
  return bytes
}

const toolName = (item: string | FixedTool) => typeof item === 'string' ? item : item.name

function checkSource(source: McpSource) {
  const { tools, timeoutMs = 30_000 } = source
  const local = (path: string) => isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
  if ('command' in source) {
    const { command, args, cwd } = source
    if (!local(command) || !local(cwd) || (process.platform === 'win32' && !/\.exe$/i.test(command)) ||
      !statSync(command).isFile() || !statSync(cwd).isDirectory() ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      (source.isolatedEnv && !source.isolatedHome)) throw new McpError('Invalid MCP source')
  } else if (!('http' in source)) throw new McpError('Invalid MCP source')
  if (!Array.isArray(tools) || tools.some(item => !toolName(item)?.trim()) ||
      new Set(tools.map(toolName)).size !== tools.length || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new McpError('Invalid MCP source')
  }
  if ((source.idleSeconds !== undefined && (!source.reuse || !Number.isInteger(source.idleSeconds) ||
      source.idleSeconds < 1 || source.idleSeconds > 600)) ||
      (source.pngMaxEdge !== undefined && (!source.png || !Number.isInteger(source.pngMaxEdge) ||
      source.pngMaxEdge < 128 || source.pngMaxEdge > 4096)) ||
      ('assets' in source && source.assets && !source.isolatedHome)) throw new McpError('Invalid MCP source options')
  return timeoutMs
}

type Session = { client: Client, signal: AbortSignal, tools: Tool[] }

// Bound all pages together and require an explicit end. SDK auto-pagination
// treats a repeated page/cursor as success, which cannot establish uniqueness.
async function listTools(client: Client, signal: AbortSignal) {
  const tools: Tool[] = []
  const seen = new Set<string>()
  let cursor: string | undefined, remaining = limit
  do {
    const page = await client.request({ method: 'tools/list', params: { cursor } }, { signal })
    remaining -= size(page)
    if (remaining < 0) throw new McpError('MCP data too large')
    tools.push(...page.tools)
    cursor = page.nextCursor
    if (cursor === undefined) return tools
    if (seen.has(cursor) || seen.size >= 63) throw new McpError('Incomplete MCP catalog')
    seen.add(cursor)
  } while (true)
}

// One slot belongs to one dedicated bridge process. Never cache a tool list
// or replay an interrupted call, even if the server went away between requests.
export type ServerSlot = { current?: { source: McpSource, client: Client, binding?: string, session: string } }

async function stdio(source: StdioSource, home?: string) {
  const { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  // The SDK merges env on top of its own inherited defaults. Clear those too.
  const env = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map(key => [key, '']))
  if (process.platform === 'win32') {
    env.SYSTEMROOT = process.env.SystemRoot!
    env.SYSTEMDRIVE = process.env.SystemDrive!
    env.PATH = join(env.SYSTEMROOT, 'System32')
    // npm's Windows package shims call node.exe by name. Expose only the
    // reviewed Node installation, without inheriting the owner's other tools.
    const nodeDir = dirname(source.command)
    if (home && source.args[0] === join(nodeDir,'node_modules/npm/bin/npx-cli.js') &&
        source.command.toLowerCase() === join(nodeDir,'node.exe').toLowerCase()) {
      env.PATH += ';' + nodeDir
      env.COMSPEC = join(env.SYSTEMROOT,'System32/cmd.exe')
      env.PATHEXT = '.COM;.EXE;.BAT;.CMD'
      env.npm_config_update_notifier = 'false'
      env.npm_config_audit = 'false'
    }
  }
  if (home) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP']) env[key] = home
    for (const [key, value] of Object.entries(source.isolatedEnv ?? {})) {
      if (!['AGENT_DESKTOP_HOME=ILSON_HOME_DIR','WB_DATA_DIR=ILSON_HOME_DIR','WB_ANALYSIS=1',
        'WB_AUTHORITY=connection','WB_ENGINE=camoufox','WB_ENGINE=electron'].includes(key + '=' + value))
        throw new McpError('Invalid MCP environment')
      env[key] = value === 'ILSON_HOME_DIR' ? home : value
    }
    if (source.assets) env.ILSON_ASSETS = stageAssets(home, source.assets)
  }
  return new StdioClientTransport({
    command: source.command, args: source.args, cwd: source.cwd, env, stderr: 'ignore',
    maxBufferSize: source.pngMaxEdge ? 16 * limit : limit,
  })
}

async function connect(source: McpSource, signal: AbortSignal, home?: string) {
  const { Client } = await import('@modelcontextprotocol/client')
  const transport = 'http' in source
    ? await (await import('./mcp-http.ts')).httpTransport(source.http, signal)
    : await stdio(source, home)
  const client = new Client({ name: 'ilson', version: '0.0.9' })
  try {
    signal.throwIfAborted()
    await client.connect(transport, { signal })
    return client
  } catch (err) {
    await client.close()
    throw err
  }
}

async function withServer<T>(source: McpSource, run: (session: Session) => Promise<T>, slot?: ServerSlot, binding?: string) {
  let signal: AbortSignal | undefined
  let temporary: string | undefined
  try {
    signal = AbortSignal.timeout(checkSource(source))
    if (slot?.current && (slot.current.binding !== binding || !isDeepStrictEqual(slot.current.source, source))) {
      throw new McpError('Wrong MCP source')
    }
    // The named launcher sets TEMP per agent. Never reuse discovery state at runtime.
    let home: string | undefined
    if (source.isolatedHome && !('http' in source)) {
      // Leave room for Windows servers that replace nested state files via MAX_PATH APIs.
      if (binding) home = join(process.env.TEMP!, 'mcp-' + hash(JSON.stringify([binding, source.namespace])).slice(0,32))
      else {
        if (slot) throw new McpError('Persistent MCP home requires a binding')
        home = temporary = mkdtempSync(join(tmpdir(), 'ilson-mcp-'))
      }
    }
    const client = slot?.current?.client ?? await connect(source, signal, home)
    if (slot && !slot.current) {
      slot.current = { source, client, binding, session: randomUUID() }
      client.onclose = () => { if (slot.current?.client === client) delete slot.current }
    }
    try {
      const tools = await listTools(client, signal)
      signal.throwIfAborted()
      return await run({ client, signal, tools })
    } finally {
      if (!slot) await client.close()
    }
  } catch (error) {
    if (signal?.aborted) throw new McpError('MCP deadline reached', 'deadline')
    if (error instanceof McpError) throw error
    if (error && typeof error === 'object' && 'code' in error && error.code === 'changed') {
      throw new McpError('Approved resource changed', 'changed')
    }
    if (error && typeof error === 'object' && 'code' in error &&
        (error.code === 'invalid' || error.code === 'unsupported' || error.code === 'too_large')) {
      throw new McpError('Invalid MCP content', error.code)
    }
    throw new McpError('MCP server or protocol failure')
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
  }
}

function select(source: McpSource, tools: Tool[], name: string) {
  const matches = tools.filter(tool => tool.name === name)
  if (matches.length !== 1) throw new McpError('Expected one matching MCP tool')
  const tool = matches[0]!
  const entry: CatalogEntry = {
    namespace: source.namespace, summary: source.summary, name, description: tool.description ?? '',
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
  }
  return { tool, entry }
}

// Discovery and direct calls must independently resolve the same approved tool.
function approvedTool(source: McpSource, entry: CatalogEntry) {
  const spec = source.tools.find(item => toolName(item) === entry.name)
  if (!spec || entry.namespace !== source.namespace) throw new McpError('MCP tool not allowed')
  return spec
}

function allowsPng(source: McpSource, spec: string | FixedTool) {
  return source.png && (typeof spec === 'string' || !spec.resultSha256)
}

// Keep the server's original declaration in the approved file for drift checks.
// Only its narrowed form goes to Pi. The bridge enforces the same restriction
// even for callers using the registered program directly.
export function publicEntry(source: McpSource, entry: CatalogEntry): CatalogEntry {
  const spec = approvedTool(source, entry)
  if (source.reuse) entry = { ...entry, reuse: true }
  if (allowsPng(source, spec)) entry = { ...entry, png: true }
  if (typeof spec === 'string') return entry
  const properties = Object.fromEntries(Object.entries(spec.input).map(([key, value]) =>
    [key, { type: typeof value, enum: [value] }]))
  return { ...entry, description: spec.description, inputSchema: {
    type: 'object', required: Object.keys(properties), properties, additionalProperties: false,
  } }
}

async function validateInput(entry: CatalogEntry, input: Record<string, unknown>) {
  checkSize(input)
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/client/validators/ajv')
  const validate = new AjvJsonSchemaValidator().getValidator(entry.inputSchema)
  if (!validate(input).valid) throw new McpError('Invalid MCP arguments', 'invalid')
}

export async function prepareMcp(source: McpSource): Promise<CatalogEntry[]> {
  if (!source.tools?.length) throw new McpError('Invalid MCP source')
  return withServer(source, ({ tools }) => selectMcpTools(source, tools))
}

// Discovery closes the transport before the operator starts reviewing the list.
export async function discoverMcp(source: Omit<StdioSource, 'tools'> | Omit<HttpSource, 'tools'>) {
  return withServer({ ...source, tools: [] }, async ({ tools }) =>
    tools.map(({ name, description, inputSchema, outputSchema }) => ({ name, description, inputSchema, outputSchema })))
}

export async function selectMcpTools(source: McpSource, tools: Tool[]) {
  const entries = []
  for (const item of source.tools) {
    const { entry } = select(source, tools, toolName(item))
    if (typeof item !== 'string') await validateInput(entry, item.input)
    entries.push(entry)
  }
  return entries
}

export async function callMcp(source: McpSource, entry: CatalogEntry, input: Record<string, unknown>,
                              slot?: ServerSlot, images?: Png[], binding?: string,
                              live?: import('./catalog-binding.ts').LiveTools): Promise<unknown> {
  if (live && entry.name===live.list) {
    // Only publish the names authorized by the PC. Fixed-input tools expose
    // their restricted declaration even when fetched on demand.
    return withServer(source, async ({ tools })=>{
      const allowed = new Set(source.tools.map(toolName))
      const selected = tools.filter(t=>!allowed.size || allowed.has(t.name))
      const names = selected.map(t=>t.name)
      const spec = allowed.size ? source : {...source,tools:names}
      return selected.map(t=>{
        const e=publicEntry(spec,select(spec,tools,t.name).entry)
        return {name:t.name,description:e.description,inputSchema:e.inputSchema}
      })
    }, source.reuse === true ? slot : undefined, binding)
  }
  const indirect = live?.invoke!==undefined && entry.name===live.invoke
  if (indirect) {
    if (source.tools.length || typeof input.name!=='string' || !input.name ||
        !input.arguments || typeof input.arguments!=='object' || Array.isArray(input.arguments))
      throw new McpError('Invalid MCP request','invalid')
    entry = {...entry,name:input.name}
    input = input.arguments as Record<string,unknown>
  }
  const spec = indirect ? entry.name : approvedTool(source, entry)
  if (typeof spec !== 'string' && !isDeepStrictEqual(input, spec.input)) {
    throw new McpError('Expected the approved MCP arguments', 'invalid')
  }
  return withServer(source, async ({ client, signal, tools }) => {
    const current = select(source, tools, entry.name)
    if (!live && !isDeepStrictEqual(current.entry, entry)) throw new McpError('MCP tool definition changed', 'changed')
    await validateInput(current.entry, input)
    signal.throwIfAborted()
    // The explicit definition pins SDK output validation to the tool selected above.
    const reply = await client.callTool({ name: entry.name, arguments: input }, { signal, toolDefinition: current.tool })
    if (reply.isError) throw new McpError('MCP tool reported an error', 'tool_error')
    const texts: string[] = []
    for (const block of reply.content) {
      if (block.type === 'text') texts.push(block.text)
      else if (block.type !== 'image' || !images || !allowsPng(source, spec)) {
        throw new McpError('Unsupported MCP content', 'unsupported')
      }
    }
    const pngs = pngBlocks(reply.content, source.pngMaxEdge ? 16 * limit : limit)
    if (!texts.length && !pngs.length && reply.structuredContent === undefined) throw new McpError('Empty MCP response')
    const result = reply.structuredContent === undefined ? (texts.length ? texts.join('\n') : null) : reply.structuredContent
    const resultBytes = checkSize(result)
    if (typeof spec !== 'string' && spec.resultSha256 && hash(JSON.stringify(result)) !== spec.resultSha256) {
      throw new McpError('MCP result changed', 'changed')
    }
    if (pngs.length) {
      if (source.pngMaxEdge) {
        await fitPngs(pngs, source.pngMaxEdge, limit - resultBytes - 1024)
        signal.throwIfAborted()
      }
      checkSize({ value: result, images: pngs })
      images!.push(...pngs)
    }
    return result
  }, source.reuse === true ? slot : undefined, binding)
}

import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { STATUS_CODES } from 'node:http'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Client, Tool } from '@modelcontextprotocol/client'
import type { CatalogEntry, FixedTool, McpSource as StdioSource, HttpSource, ServerSource as McpSource } from './catalog-types.ts'
import { hash, size } from './protocol.ts'
import { fitPngs, pngBlocks, type Png } from './images.ts'
import { stageAssets } from './catalog-assets.ts'
import { blocked, CallError, clip } from './call-error.ts'

const badInput = (message: string) => new CallError(message, 'invalid', true)
const limit = 1024 * 1024
const tooLarge = (what: string, keep = true) => new CallError(what + ' is too large. The limit is 1 MiB', 'too_large', keep)
function checkSize(value: unknown, what: string) {
  const bytes = size(value)
  if (bytes > limit) throw tooLarge(what)
  return bytes
}
const reasonChars = 8000

const toolName = (item: string | FixedTool) => typeof item === 'string' ? item : item.name

function checkSource(source: McpSource) {
  const { tools, timeoutMs = 30_000 } = source
  const local = (path: string) => isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
  if ('command' in source) {
    const { command, args, cwd } = source
    if (!local(command) || !local(cwd) || (process.platform === 'win32' && !/\.exe$/i.test(command)) ||
      !statSync(command).isFile() || !statSync(cwd).isDirectory() ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      (source.isolatedEnv && !source.isolatedHome)) throw new CallError('Invalid MCP source')
  } else if (!('http' in source)) throw new CallError('Invalid MCP source')
  if (!Array.isArray(tools) || tools.some(item => !toolName(item)?.trim()) ||
      new Set(tools.map(toolName)).size !== tools.length || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new CallError('Invalid MCP source')
  }
  if ((source.idleSeconds !== undefined && (!source.reuse || !Number.isInteger(source.idleSeconds) ||
      source.idleSeconds < 1 || source.idleSeconds > 600)) ||
      (source.pngMaxEdge !== undefined && (!source.png || !Number.isInteger(source.pngMaxEdge) ||
      source.pngMaxEdge < 128 || source.pngMaxEdge > 4096)) ||
      ('assets' in source && source.assets && !source.isolatedHome)) throw new CallError('Invalid MCP source options')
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
    if (remaining < 0) throw new CallError("The MCP server's tool list exceeds 1 MiB. Reduce the list on the server before retrying.", 'too_large')
    tools.push(...page.tools)
    cursor = page.nextCursor
    if (cursor === undefined) return tools
    if (seen.has(cursor) || seen.size >= 63) throw new CallError('Incomplete MCP catalog')
    seen.add(cursor)
  } while (true)
}

// One slot belongs to one dedicated bridge process. Never cache a tool list
// or replay an interrupted call, even if the server went away between requests.
export type ServerSlot = { current?: { source: McpSource, client: Client, binding?: string, session: string } }

async function stdio(source: StdioSource, home?: string) {
  const { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  // The owner lets this server use their own user folder. The SDK hands on what it needs from this process.
  const own = source.isolatedHome === false
  // The SDK merges env on top of its own inherited defaults. Clear those too.
  const env = own ? {} : Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map(key => [key, '']))
  // Most servers run on Node, as does npx, which downloads them. They trust what trustSystem in mcp-http.ts does here.
  env.NODE_USE_SYSTEM_CA = '1'
  if (!own && process.platform === 'win32') {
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
        throw new CallError('Invalid MCP environment')
      env[key] = value === 'ILSON_HOME_DIR' ? home : value
    }
    if (source.assets) env.ILSON_ASSETS = stageAssets(home, source.assets)
  }
  // The library starts its own class a second time only to ask which protocol the server speaks. A subclass is asked in place.
  return new (class extends StdioClientTransport {})({
    command: source.command, args: source.args, cwd: source.cwd, env, stderr: 'ignore',
    maxBufferSize: source.pngMaxEdge ? 16 * limit : limit,
  })
}

// An HTTP server keeps a session until it is ended, and may allow only a few. Closing the connection does not end it.
export async function endServer(client: Client) {
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
  if (client.transport instanceof StreamableHTTPClientTransport) {
    const late = setTimeout(() => void client.close(), 2000)
    try { await client.transport.terminateSession() } catch { /* Not offered, or not answered in time. */ }
    clearTimeout(late)
  }
  await client.close()
}

async function connect(source: McpSource, signal: AbortSignal, home?: string) {
  const { Client } = await import('@modelcontextprotocol/client')
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/client/validators/ajv')
  const transport = 'http' in source
    ? await (await import('./mcp-http.ts')).httpTransport(source.http, signal)
    : await stdio(source, home)
  // These servers are other people's, and many speak only an earlier protocol. One validator for all of their tools
  // would check each by the first schema with the same $id.
  const client = new Client({ name: 'ilson', version: '0.1.15' }, { versionNegotiation: { mode: 'auto' },
    jsonSchemaValidator: { getValidator: schema => new AjvJsonSchemaValidator().getValidator(schema) } })
  // The library first asks which protocol the server speaks, and waits a minute for that whatever the signal says.
  // A local server that stays silent speaks an earlier one: it needs time left to start that way.
  const wait = checkSource(source), timeout = 'http' in source ? wait : wait / 2
  try {
    signal.throwIfAborted()
    await client.connect(transport, { signal, timeout })
    return client
  } catch (err) {
    await endServer(client)
    throw err
  }
}

// Why a server gave no result. Its own words pass on, as its results do. Its stderr, the library's other errors and our
// paths do not.
async function reason(error: unknown, source: McpSource, connected: boolean) {
  if (error instanceof CallError) return error
  // Our own fail(), from the checks of pictures and approved files.
  if (error && typeof error === 'object' && !(error instanceof Error) && 'code' in error && 'message' in error)
    return new CallError(String(error.message), String(error.code), connected)
  const { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } = await import('@modelcontextprotocol/client')
  if (error instanceof ProtocolError) return new CallError('The MCP server answered with an error: ' + clip(error.message, reasonChars), 'mcp_failed', true)
  if (error instanceof SdkHttpError) {
    const { status } = error, refused = status === 401 || status === 403
    return new CallError('The MCP server answered with HTTP ' + status + ' ' + (STATUS_CODES[status] ?? '') +
      (refused ? '. The owner can check its sign-in or key in Ilson' : ''), refused ? 'sign_in' : 'mcp_failed')
  }
  const wall = blocked(error)
  if (wall) return wall
  if (!connected) return new CallError('The MCP server could not be ' + ('http' in source ? 'reached' : 'started'))
  if (error instanceof SdkError && error.code !== SdkErrorCode.InvalidResult)
    return new CallError('The MCP server ended the connection without an answer')
  return new CallError('The answer of the MCP server could not be read')
}

async function withServer<T>(source: McpSource, run: (session: Session) => Promise<T>, slot?: ServerSlot, binding?: string) {
  let signal: AbortSignal | undefined
  let temporary: string | undefined
  let connected = false, overflow = false
  try {
    signal = AbortSignal.timeout(checkSource(source))
    if (slot?.current && (slot.current.binding !== binding || !isDeepStrictEqual(slot.current.source, source))) {
      throw new CallError('Wrong MCP source')
    }
    // The named launcher sets TEMP per agent. Never reuse discovery state at runtime.
    let home: string | undefined
    if (source.isolatedHome && !('http' in source)) {
      // Leave room for Windows servers that replace nested state files via MAX_PATH APIs.
      if (binding) home = join(process.env.TEMP!, 'mcp-' + hash(JSON.stringify([binding, source.namespace])).slice(0,32))
      else {
        if (slot) throw new CallError('Persistent MCP home requires a binding')
        home = temporary = mkdtempSync(join(tmpdir(), 'ilson-mcp-'))
      }
    }
    const client = slot?.current?.client ?? await connect(source, signal, home)
    connected = true
    if (slot && !slot.current) {
      slot.current = { source, client, binding, session: randomUUID() }
      client.onclose = () => { if (slot.current?.client === client) delete slot.current }
    }
    // The library ends the connection over an answer beyond its buffer. Only this event tells why.
    client.onerror = error => { overflow ||= error.message.startsWith('ReadBuffer exceeded') }
    try {
      const tools = await listTools(client, signal)
      signal.throwIfAborted()
      return await run({ client, signal, tools })
    } finally {
      if (!slot) await endServer(client)
    }
  } catch (error) {
    if (signal?.aborted) throw new CallError('No answer from the MCP server within ' + checkSource(source) / 1000 + ' s', 'deadline')
    throw overflow ? tooLarge('The answer', false) : await reason(error, source, connected)
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
  }
}

function select(source: McpSource, tools: Tool[], name: string) {
  const matches = tools.filter(tool => tool.name === name)
  if (matches.length !== 1) throw new CallError('The MCP server offers ' + (matches.length ? 'more than one' : 'no') + ' tool named ' + name)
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
  if (!spec || entry.namespace !== source.namespace) throw new CallError('MCP tool not allowed')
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
  return typeof spec === 'string' ? entry : { ...entry, ...fixedDeclaration(spec) }
}

function fixedDeclaration(spec: FixedTool) {
  const properties = Object.fromEntries(Object.entries(spec.input).map(([key, value]) =>
    [key, { type: typeof value, enum: [value] }]))
  return { description: spec.description, inputSchema: {
    type: 'object', required: Object.keys(properties), properties, additionalProperties: false,
  } }
}

async function validateInput(entry: CatalogEntry, input: Record<string, unknown>) {
  checkSize(input, 'The input')
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/client/validators/ajv')
  const { valid, errorMessage } = new AjvJsonSchemaValidator().getValidator(entry.inputSchema)(input)
  if (!valid) throw badInput('The input does not fit the tool: ' + clip(errorMessage.replace(/(^|, )data(?=[/ ])/g, '$1input'), reasonChars))
}

export async function prepareMcp(source: McpSource): Promise<CatalogEntry[]> {
  if (!source.tools?.length) throw new CallError('Invalid MCP source')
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

type LiveTools = import('./catalog-binding.ts').LiveTools

// Before it goes on, a script has to know why a call failed and whether it may have changed something.
export async function callMcp(source: McpSource, entry: CatalogEntry, input: Record<string, unknown>,
                              slot?: ServerSlot, images?: Png[], binding?: string, live?: LiveTools): Promise<unknown> {
  let called = false
  try { return await call(source, entry, input, () => { called = true }, slot, images, binding, live) }
  catch (error) {
    const { message, code, keep } = error as CallError
    const next = called ? 'The tool may already have changed something.' : 'The tool was not called.' +
      (code === 'invalid' && keep ? ' Check ' + (live ? live.list : 'await api(name)') + ', then use a new op.' : '')
    throw new CallError(message + '\n' + next, code, keep && (called || code === 'invalid' ||
      (code === 'too_large' && entry.name === live?.list)))
  }
}

async function call(source: McpSource, entry: CatalogEntry, input: Record<string, unknown>, calling: () => void,
                    slot?: ServerSlot, images?: Png[], binding?: string, live?: LiveTools): Promise<unknown> {
  if (live && entry.name===live.list) {
    if (Object.keys(input).length) throw badInput('Expected the input {} for '+live.list)
    // Only publish the names authorized by the PC. Fixed-input tools expose
    // their restricted declaration even when fetched on demand.
    return withServer(source, async ({ tools })=>{
      const allowed = new Map(source.tools.map(spec=>[toolName(spec),spec]))
      const seen = new Set<string>()
      const result = []
      let mayGrow = false
      for (const tool of tools) {
        const spec = allowed.get(tool.name)
        if (allowed.size && spec === undefined) continue
        if (seen.has(tool.name)) throw new CallError('The MCP server offers more than one tool named '+tool.name)
        seen.add(tool.name)
        if (typeof spec === 'object' || tool.description === undefined) mayGrow = true
        const fields = typeof spec === 'object' ? fixedDeclaration(spec)
          : {description:tool.description ?? '',inputSchema:tool.inputSchema}
        result.push({name:tool.name,...fields})
      }
      // Don't overflow the job/bridge envelope by adding empty descriptions to a list
      // that fit on the way in. Preserve the usual row shape for lists that already fit.
      // Without either expansion the projection is no larger than the bounded server pages.
      if (!mayGrow || size(result) <= limit) return result
      const compact = result.map(row => row.description ? row : {name:row.name,inputSchema:row.inputSchema})
      if (size(compact) <= limit) return compact
      throw new CallError('The enabled tool list exceeds 1 MiB. Select fewer tools in Ilson, then use a new op.', 'too_large', true)
    }, source.reuse === true ? slot : undefined, binding)
  }
  const indirect = live?.invoke!==undefined && entry.name===live.invoke
  if (indirect) {
    if (source.tools.length || Object.keys(input).length!==2 || typeof input.name!=='string' || !input.name ||
        !input.arguments || typeof input.arguments!=='object' || Array.isArray(input.arguments))
      throw badInput('Expected the input {name, arguments: {...}}')
    entry = {...entry,name:input.name}
    input = input.arguments as Record<string,unknown>
  }
  const spec = indirect ? entry.name : approvedTool(source, entry)
  if (typeof spec !== 'string' && !isDeepStrictEqual(input, spec.input)) {
    throw badInput('The input does not fit the tool: only the approved values are allowed')
  }
  return withServer(source, async ({ client, signal, tools }) => {
    if (indirect && !tools.some(tool => tool.name === entry.name)) throw badInput('The MCP server offers no tool named ' + entry.name)
    const current = select(source, tools, entry.name)
    if (!live && !isDeepStrictEqual(current.entry, entry)) {
      throw new CallError('The tool definition changed since the owner approved it. The owner can check the server in Ilson', 'changed')
    }
    await validateInput(current.entry, input)
    signal.throwIfAborted()
    // The explicit definition pins SDK output validation to the tool selected above.
    calling()
    const reply = await client.callTool({ name: entry.name, arguments: input }, { signal, toolDefinition: current.tool })
    const texts = reply.content.flatMap(block => block.type === 'text' ? block.text : [])
    if (reply.isError) {
      const text = texts.join('\n').trim() || (reply.structuredContent ? JSON.stringify(reply.structuredContent) : '')
      throw new CallError('The tool reported an error' + (text ? ': ' + clip(text, reasonChars) : ' without a reason'), 'tool_error', true)
    }
    for (const { type } of reply.content) {
      if (type === 'text' || (type === 'image' && images && allowsPng(source, spec))) continue
      throw new CallError('The answer holds ' + type + ' content, which does not pass here' +
        (type === 'image' ? '. The owner can allow PNG in the server settings with "png": true' : ''), 'unsupported', true)
    }
    const pngs = pngBlocks(reply.content, source.pngMaxEdge ? 16 * limit : limit)
    // A tool may have nothing to say about a success.
    const result = reply.structuredContent ?? (texts.length ? texts.join('\n') : null)
    const resultBytes = checkSize(result, 'The answer')
    if (typeof spec !== 'string' && spec.resultSha256 && hash(JSON.stringify(result)) !== spec.resultSha256) {
      throw new CallError('The answer is not the approved one', 'changed', true)
    }
    if (pngs.length) {
      if (source.pngMaxEdge) {
        await fitPngs(pngs, source.pngMaxEdge, limit - resultBytes - 1024)
        signal.throwIfAborted()
      }
      checkSize({ value: result, images: pngs }, 'The answer')
      images!.push(...pngs)
    }
    return result
  }, source.reuse === true ? slot : undefined, binding)
}

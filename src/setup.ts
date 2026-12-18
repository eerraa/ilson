// Owner setup for agents without the web manager. It uses the same catalog
// library and wizard as the manager. Nothing here registers a catalog, issues a
// grant, signs in, or changes a connection. Only an explicit --execute starts an MCP server.
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { catalogLibrary } from './catalog-library.ts'
import { localResources } from './local-resources.ts'
import { Refused } from './management-state.ts'
import { ownerImports } from './owner-imports.ts'
import { catalogLabel } from './worker/catalog-program.ts'
import { endpoint } from './worker/mcp-http.ts'
import { loginSaved } from './worker/mcp-oauth.ts'

export type SetupDeps = {
  ownerImports: (step: string, input?: unknown) => unknown
  library: Pick<ReturnType<typeof catalogLibrary>, 'review' | 'handle'>
  readStdin: () => Promise<string>
  oauthSaved: (url: string, account: string) => boolean
}
type Result = { status: string, [key: string]: unknown }

export const usage = `Ilson owner setup. Run from the installed Ilson folder. Prints one JSON object.
Exit code 0 means "status":"ok", 1 is any other status, 2 is a usage error.

  node src/setup.ts sources [--profile "Codex" | "Claude Code" | "Antigravity" | "Pi"]
      List skill folders detected in this Windows profile and MCP servers from the Codex,
      Claude Code, Antigravity and Pi configuration files. "profiles" lists each detected
      configuration file with its server count, including files with no servers.
      --profile limits the MCP servers, profiles and issues to that exact name. Skill folders
      are always listed in full. Reads files only. Starts nothing and returns no secrets.

  node src/setup.ts local migrate
  node src/setup.ts skills installed
  node src/setup.ts skills compare|remove --name <name> --revision <revision>
  node src/setup.ts mcp list
  node src/setup.ts mcp add --name <name> (--url <url> | --command "<line>" | --config <file.json>)
  node src/setup.ts mcp edit --name <name> --revision <revision> --config <file.json>
  node src/setup.ts mcp get|enable|disable|remove --name <name> --revision <revision>
  node src/setup.ts mcp test --name <name> --revision <revision> --execute
      Manage local items with revisions from the latest list. No live grant is changed.
      Only test starts a server here. Adding a configuration does not execute it.

  node src/setup.ts skills list    (--source <id> | --root <dir>) --namespace <ns> [--label <label>]
  node src/setup.ts skills review  (--source <id> | --root <dir>) --namespace <ns> --skill <name>... [--label <label>] [--manifest]
  node src/setup.ts skills install (--source <id> | --root <dir>) --namespace <ns> --skill <name>... --digest <sha256> [--label <label>]
      Read SKILL.md folders, including linked ones. Runs no scripts.

  node src/setup.ts mcp resolve  --command "<line>" | --command -
      Check one launch command line. Starts nothing. "-" reads the line from stdin.
  node src/setup.ts mcp discover <server> [--namespace <ns>] [--label <label>] [--summary <text>] --execute
  node src/setup.ts mcp review   <server> (--tool <name>... | --selection <file.json>) --execute [--manifest]
  node src/setup.ts mcp install  <server> (--tool <name>... | --selection <file.json>) --digest <sha256> --execute
      <server> is one of
        --name <name> --revision <revision>  a local item from mcp list
        --ref <ref>                     a detected MCP server from "sources"
        --command "<line>" | --command -  a stdio launch line
        --url <https-url> --namespace <ns> [--oauth <alias>]  a Streamable HTTP endpoint
      --execute starts that one server as the current Windows user, or connects to that URL,
      to list its tools. Without it the command returns "execute-required" and starts nothing.

  node src/setup.ts library list
  node src/setup.ts library remove --id <uuid> --digest <sha256>

install repeats the review and saves a reviewed copy and a local item only when
the new digest equals --digest. Otherwise it returns "changed". Review the result again.
Registration and grants stay separate: node src/catalog.ts register, node src/cli.ts grant add.
An OAuth server returns "oauth-required" until the owner signs in with node src/worker/mcp-oauth.ts login.
Keep tokens and keys out of command lines. Use --command - to keep a line out of the process list.
`

const sha = z.string().regex(/^[a-f0-9]{64}$/)
const skillsImport = z.object({ items: z.array(z.looseObject({ id: z.string(), label: z.string(), root: z.string() })) })
const oauthAlias = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)
const mcpItem = z.looseObject({
  profile: z.string(), ref: sha, label: z.string(), namespace: z.string(),
  transport: z.string(), target: z.string(), oauth: z.string().optional(), blocked: z.string().optional(),
})
type McpItem = z.output<typeof mcpItem>
// MCP servers are imported only from these applications' own configuration files.
const mcpProfiles = ['Codex', 'Claude Code', 'Antigravity', 'Pi'] as const
const mcpProfile = z.enum(mcpProfiles)
const mcpImport = z.object({
  profiles: z.array(z.object({ profile: mcpProfile, count: z.number().int().nonnegative(), available: z.number().int().nonnegative() })),
  items: z.array(mcpItem), issues: z.array(z.string()),
})
const commandImport = z.union([
  z.object({
    status: z.literal('ok'),
    item: z.looseObject({ label: z.string(), namespace: z.string(), target: z.string() }),
    source: z.looseObject({ command: z.string(), args: z.array(z.string()), cwd: z.string() }),
  }),
  z.object({ status: z.enum(['invalid', 'unavailable', 'unsupported']) }),
])
const selectionFile = z.array(z.union([z.string(), z.looseObject({ name: z.string() })])).min(1).max(1024)

const options = {
  help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
  name: { type: 'string' }, revision: { type: 'string' }, config: { type: 'string' },
  profile: { type: 'string' }, source: { type: 'string' }, root: { type: 'string' },
  namespace: { type: 'string' }, label: { type: 'string' }, summary: { type: 'string' },
  skill: { type: 'string', multiple: true }, tool: { type: 'string', multiple: true },
  selection: { type: 'string' }, ref: { type: 'string' }, command: { type: 'string' },
  url: { type: 'string' }, oauth: { type: 'string' },
  execute: { type: 'boolean' }, digest: { type: 'string' }, manifest: { type: 'boolean' }, id: { type: 'string' },
} as const
type Options = ReturnType<typeof parseArgs<{ options: typeof options, allowPositionals: true }>>['values']

class Usage extends Error {}
const need = (value: string | undefined, name: string) => {
  if (!value) throw new Usage(name + ' is required')
  return value
}

// Match the manager's label rule. Fall back to the explicit --label.
function labelFrom(text: string) {
  const value = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 40).replace(/-+$/, '')
  return catalogLabel.test(value) ? value : undefined
}

async function readStdin() {
  let text = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    text += chunk
    if (text.length > 8192) throw new Usage('stdin is too long')
  }
  return text
}

function manifestSummary(json: string) {
  const manifest = JSON.parse(json)
  return {
    servers: (manifest.servers ?? []).map((s: { source: Record<string, unknown>, entries: { name: string }[] }) => {
      const { tools: _tools, ...source } = s.source
      return { source, entries: s.entries.map(e => e.name) }
    }),
  }
}

// An issue belongs to a profile when it names that profile first.
const issueOf = (issue: string, profile: string) =>
  issue === profile || issue.startsWith(profile) && /^[^\p{L}\p{N}]/u.test(issue.slice(profile.length))

async function sources(opts: Options, deps: SetupDeps): Promise<Result> {
  const profile = opts.profile
  if (profile !== undefined && !mcpProfile.safeParse(profile).success)
    throw new Usage('--profile must be one of ' + mcpProfiles.map(p => '"' + p + '"').join(', '))
  const skills = skillsImport.parse(await deps.ownerImports('skills'))
  const mcp = mcpImport.parse(await deps.ownerImports('mcp', {}))
  const only = <T>(rows: T[], of: (row: T) => boolean) => profile === undefined ? rows : rows.filter(of)
  const issues = only(mcp.issues, issue => issueOf(issue, profile!))
  return {
    status: 'ok', skills: skills.items,
    profiles: only(mcp.profiles, row => row.profile === profile), mcp: only(mcp.items, item => item.profile === profile),
    ...(issues.length && { issues }),
  }
}

async function skills(step: string, opts: Options, deps: SetupDeps): Promise<Result> {
  if (!['list', 'review', 'install'].includes(step)) throw new Usage('Unknown skills step')
  if (!!opts.source === !!opts.root) throw new Usage('Pass exactly one of --source or --root')
  let root = opts.root, sourceLabel: string | undefined
  if (opts.source) {
    const found = skillsImport.parse(await deps.ownerImports('skills')).items.find(i => i.id === opts.source)
    if (!found) return { status: 'source-changed' }
    root = found.root
    sourceLabel = found.label
  }
  const namespace = need(opts.namespace, '--namespace')
  const label = opts.label ?? labelFrom(sourceLabel ?? namespace)
  if (!label) throw new Usage('--label is required')
  const base = { key: null, label, source: { root: root!, namespace } }
  const listed = await deps.library.review('skills-list', base) as Result
  const head = { root, namespace, label }
  if (step === 'list' || listed.status !== 'ok')
    return { status: listed.status, ...head, names: listed.names, ...(listed.links ? { links: listed.links } : {}) }
  if (!opts.skill?.length) throw new Usage('--skill is required')
  if (step === 'install') sha.parse(need(opts.digest, '--digest'))
  const review = await deps.library.review('skills-review', { ...base, selected: opts.skill }) as Result
  if (review.status !== 'ok') return { status: review.status, ...head }
  if (step === 'review') return {
    status: 'ok', ...head, selected: opts.skill, count: review.count, digest: review.digest,
    previews: review.previews, ...(opts.manifest && { manifest: review.json }),
  }
  if (review.digest !== opts.digest) return { status: 'changed', ...head }
  const installed = await deps.library.handle('install', { ticket: review.ticket }) as Result
  return { ...installed, ...head }
}

// A detected MCP server goes to the wizard by reference only. A direct command goes as a
// launch description. The wizard adds isolatedHome to both itself.
async function mcpSource(opts: Options, deps: SetupDeps) {
  if ([opts.name, opts.ref, opts.command, opts.url].filter(v => v !== undefined).length !== 1)
    throw new Usage('Pass exactly one of --name, --ref, --command or --url')
  if (opts.oauth !== undefined && opts.url === undefined) throw new Usage('--oauth applies to --url only')
  if (opts.name !== undefined) {
    const revision = sha.parse(need(opts.revision,'--revision'))
    const list = await localResources().run('mcp','list',{})
    const item = z.array(z.looseObject({
      name:z.string(),revision:sha,enabled:z.boolean(),valid:z.boolean(),target:z.string(),oauth:z.string().optional(),
    })).parse(list.items).find(i=>i.name===opts.name && i.revision===revision)
    if (!item) return {result:{status:'source-changed'}}
    if (!item.enabled || !item.valid) return {result:{status:item.enabled ? 'invalid' : 'disabled'}}
    return {item, label:opts.label ?? labelFrom(opts.name), source:{localName:opts.name,revision}}
  }
  if (opts.url !== undefined) {
    const namespace = need(opts.namespace, '--namespace')
    let url: URL
    try { url = endpoint(opts.url) } catch { return { result: { status: 'invalid' } } }
    if (opts.oauth !== undefined && !oauthAlias.safeParse(opts.oauth).success) return { result: { status: 'invalid' } }
    const item = { label: labelFrom(namespace) ?? namespace, namespace, transport: 'http', target: url.href,
      ...(opts.oauth !== undefined && { oauth: opts.oauth }) }
    const http = { url: url.href, ...(opts.oauth !== undefined && { auth: { oauth: opts.oauth } }) }
    const summary = opts.summary ?? ('MCP · ' + url.host).slice(0, 300)
    return { item, label: opts.label ?? labelFrom(namespace), source: { http, namespace, summary } }
  }
  if (opts.ref) {
    if (opts.summary !== undefined) throw new Usage('--summary applies to --command only')
    const { items } = mcpImport.parse(await deps.ownerImports('mcp', {}))
    const item = items.find(i => i.ref === opts.ref)
    if (!item) return { result: { status: 'source-changed' } }
    if (item.blocked) return { result: { status: item.blocked, item } }
    const namespace = opts.namespace ?? item.namespace
    return { item, label: opts.label ?? labelFrom(item.label), source: { sourceRef: item.ref, namespace } }
  }
  const raw = opts.command === '-' ? (await deps.readStdin()).replace(/\r?\n$/, '') : opts.command!
  const resolved = commandImport.parse(await deps.ownerImports('command', { command: raw }))
  if (resolved.status !== 'ok') return { result: { status: resolved.status } }
  const { command, args, cwd } = resolved.source
  const namespace = opts.namespace ?? resolved.item.namespace
  const summary = opts.summary ?? ('Command · ' + resolved.item.label).slice(0, 300)
  return {
    item: resolved.item, label: opts.label ?? labelFrom(resolved.item.label),
    resolved: { command, args, cwd }, source: { command, args, cwd, namespace, summary },
  }
}

async function selection(opts: Options) {
  if (!!opts.tool?.length === !!opts.selection) throw new Usage('Pass --tool or --selection')
  if (opts.tool) return opts.tool
  return selectionFile.parse(JSON.parse(readFileSync(opts.selection!, 'utf8').replace(/^﻿/, '')))
}

async function mcp(step: string, opts: Options, deps: SetupDeps): Promise<Result> {
  if (!['resolve', 'discover', 'review', 'install'].includes(step)) throw new Usage('Unknown mcp step')
  if (step === 'resolve' && (opts.ref || opts.url || opts.name)) throw new Usage('resolve takes --command only')
  const selected = step === 'review' || step === 'install' ? await selection(opts) : undefined
  if (step === 'install') sha.parse(need(opts.digest, '--digest'))
  const plan = await mcpSource(opts, deps)
  if ('result' in plan) return plan.result as Result
  const { item, label, source } = plan
  if (step === 'resolve') return { status: 'ok', item, source: 'resolved' in plan ? plan.resolved : undefined }
  if (!opts.execute) return { status: 'execute-required', item }
  if (!label) throw new Usage('--label is required')
  const oauth = 'oauth' in item && typeof item.oauth === 'string' ? item.oauth : undefined
  if (oauth) {
    let saved = false
    try { saved = deps.oauthSaved(item.target, oauth) } catch {}
    if (!saved) return { status: 'oauth-required', item, login: ['node', 'src/worker/mcp-oauth.ts', 'login', item.target, oauth] }
  }
  const head = { item, label, namespace:'namespace' in source ? source.namespace : undefined }
  const base = { key: null, label, source }
  const found = await deps.library.review('discover', base) as Result
  if (found.status !== 'ok') return { status: found.status, ...head }
  const tools = found.tools as { name: string, description?: string }[]
  if (step === 'discover') return { status: 'ok', ...head, tools }
  const review = await deps.library.review('review', { ...base, tools, selected }) as Result
  if (review.status !== 'ok') return { status: review.status, ...head }
  if (step === 'review') return {
    status: 'ok', ...head, selected, count: review.count, digest: review.digest,
    ...manifestSummary(String(review.json)), ...(opts.manifest && { manifest: review.json }),
  }
  if (review.digest !== opts.digest) return { status: 'changed', ...head }
  const installed = await deps.library.handle('install', { ticket: review.ticket }) as Result
  return { ...installed, ...head }
}

// Commands for editable items share the same mutation guards as the UI.
async function localCommand(kind:'mcp'|'skills', step:string, opts:Options, deps:SetupDeps):Promise<Result> {
  const {run} = localResources()
  if (step === 'list' || step === 'installed') return run(kind,'list',{})
  const name = need(opts.name,'--name')
  const revision = step === 'add' ? undefined : sha.parse(need(opts.revision,'--revision'))
  if (step === 'test' && !opts.execute) return {status:'execute-required'}
  if (step === 'enable' || step === 'disable') return run(kind,'toggle',{name,revision,enabled:step === 'enable'})
  if (step === 'add' || step === 'edit') {
    if ([opts.config,opts.url,opts.command].filter(v=>v!==undefined).length!==1)
      throw new Usage('Pass exactly one of --url, --command or --config')
    if (step === 'edit' && !opts.config) throw new Usage('Use --config for edit')
    let config
    if (opts.config) {
      const text = opts.config === '-' ? await deps.readStdin() : readFileSync(opts.config,'utf8')
      config = JSON.parse(text.replace(/^\uFEFF/,''))
    } else if (opts.url) {
      config = {url:opts.url}
    } else {
      const command = opts.command === '-' ? (await deps.readStdin()).trimEnd() : opts.command
      const result = commandImport.parse(await deps.ownerImports('command',{command}))
      if (result.status !== 'ok') return {status:result.status}
      const {command:program,args,cwd} = result.source
      config = {command:program,args,cwd}
    }
    return run(kind,'save',{name,...(revision && {revision}),config})
  }
  return run(kind,step,{name,revision})
}

async function library(step: string, opts: Options, deps: SetupDeps): Promise<Result> {
  if (step === 'list') return await deps.library.handle('list', undefined) as Result
  if (step === 'remove')
    return await deps.library.handle('remove', { id: need(opts.id, '--id'), digest: need(opts.digest, '--digest') }) as Result
  throw new Usage('Unknown library step')
}

export async function runSetup(argv: string[], partial: Partial<SetupDeps> = {}): Promise<{ code: number, text: string }> {
  let parsed
  try { parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true }) }
  catch { return { code: 2, text: JSON.stringify({ status: 'usage', error: 'Unknown or malformed option. See --help.' }) } }
  const { values: opts, positionals: [group, step, ...extra] } = parsed
  if (opts.help || !group) return { code: opts.help ? 0 : 2, text: usage.trimEnd() }
  const deps: SetupDeps = {
    ownerImports: partial.ownerImports ?? ownerImports,
    library: partial.library ?? catalogLibrary(),
    readStdin: partial.readStdin ?? readStdin,
    oauthSaved: partial.oauthSaved ?? ((url, account) => loginSaved(endpoint(url), account)),
  }
  let result: Result
  try {
    if (extra.length) throw new Usage('Unexpected argument')
    if (group === 'sources' && step === undefined) result = await sources(opts, deps)
    else if (group === 'local' && step === 'migrate') {
      const {run} = localResources()
      const skills = await run('skills','migrate',{})
      const mcp = await run('mcp','migrate',{})
      result = {status:skills.status === 'ok' && mcp.status === 'ok' ? 'ok' : 'partial',skills,mcp}
    }
    else if (group === 'skills' && step && ['installed','remove','compare'].includes(step)) result = await localCommand(group,step,opts,deps)
    else if (group === 'mcp' && step && ['list','get','add','edit','remove','enable','disable','test'].includes(step)) result = await localCommand(group,step,opts,deps)
    else if (group === 'skills') result = await skills(step ?? '', opts, deps)
    else if (group === 'mcp') result = await mcp(step ?? '', opts, deps)
    else if (group === 'library') result = await library(step ?? '', opts, deps)
    else throw new Usage('Unknown command')
  } catch (error) {
    // Never echo input. A command line or file can hold a secret.
    if (error instanceof Usage) return { code: 2, text: JSON.stringify({ status: 'usage', error: error.message }) }
    result = { status: error instanceof Refused ? error.message
      : error instanceof z.ZodError || error instanceof SyntaxError ? 'invalid' : 'failed' }
  }
  return { code: result.status === 'ok' ? 0 : 1, text: JSON.stringify(result, null, 2) }
}

if (import.meta.main) {
  const { code, text } = await runSetup(process.argv.slice(2))
  process.stdout.write(text + '\n')
  process.exitCode = code
}

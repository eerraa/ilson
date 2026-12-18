// Local owner only. <home>/mcp.json is the editable, Codex-like list of MCP
// servers on this PC. Reviewed library snapshots stay immutable and separate:
// nothing here touches the library, the database or an existing grant.
// Only 'test' starts a server, and only after the owner confirms it.
import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { httpServerSpec, serverSpec } from './catalog.ts'
import { homePath } from './home.ts'
import { identifiers, resolveProgram } from './owner-command.ts'
import { entriesOf, readManifest, type Manifest } from './worker/catalog-binding.ts'
import { catalogLabel } from './worker/catalog-program.ts'
import type { FixedTool, ServerSource } from './worker/catalog-types.ts'
import { endpoint } from './worker/mcp-http.ts'
import { discoverMcp } from './worker/mcp-runtime.ts'
import { hash } from './worker/protocol.ts'

const maxBytes = 2 * 1024 * 1024
const maxServers = 512
const uuid = z.uuid()
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const toolName = z.string().min(1).max(256)
const local = (s:string) => /^[a-z]:[\\/][^:*?"<>|\0\r\n]*$/i.test(s)
// No shells, script hosts or system launchers, even when given as an absolute path.
const shells = /^(?:cmd|command|powershell|powershell_ise|pwsh|wscript|cscript|mshta|bash|sh|zsh|wsl|wslhost|conhost|rundll32|regsvr32|msiexec|explorer|schtasks|at|runas|start|forfiles|certutil|bitsadmin|wmic|hh|installutil|regasm|regsvcs|msbuild|cmstp)\.exe$/i
const credential = /(?:^|[-_])(?:api[-_]?key|token|secret|password|passwd|authorization|bearer|auth|cookie|private[-_]?key)(?:=|$)|:\/\/[^/]*@|^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{12})/i
const secretKey = /^(?:env|environment|headers|http_headers|bearer_token\w*|token|access_token|password|secret|authorization|api_?key|cookie)$/i

// ---- Editable configuration --------------------------------------------------------

const fixed = z.strictObject({
  description:z.string().trim().min(1).max(1024),
  input:z.record(toolName, z.union([z.string(), z.boolean(), z.number()])),
  result_sha256:sha.optional(),
})
const common = {
  enabled:z.boolean().optional(),
  description:z.string().min(1).max(300).optional(),
  namespace:z.string().max(48).optional(),
  enabled_tools:z.array(toolName).min(1).max(1024).optional(),
  fixed_tools:z.record(toolName, fixed).optional(),
  tool_timeout_sec:z.number().positive().max(90).optional(),
  reuse:z.boolean().optional(), idle_seconds:z.int().optional(),
  png:z.boolean().optional(), png_max_edge:z.int().optional(),
  isolated_home:z.boolean().optional(),
  library:z.strictObject({ id:uuid, digest:sha }).optional(),
}
const stdioConfig = z.strictObject({ ...common, type:z.literal('stdio').optional(),
  command:z.string().min(1).max(256), args:z.array(z.string().max(4096)).max(64).optional(), cwd:z.string().min(1).max(256).optional(),
  isolated_env:z.record(z.string(), z.string()).optional(),
  assets:serverSpec.shape.assets,
})
const httpConfig = z.strictObject({ ...common, type:z.enum(['http','streamable-http']).optional(),
  url:z.string().max(2048), oauth:z.string().optional(),
  env_http_headers:z.strictObject({ 'x-api-key':z.string() }).optional(),
})
const sandboxConfig = z.strictObject({ ...common, type:z.literal('http').optional(), app_sandbox:z.literal(true) })
const config = z.union([stdioConfig, httpConfig, sandboxConfig])
export type LocalMcpConfig = z.output<typeof config>
export type LocalMcpResult = { status:string, [key:string]:unknown }

class Status extends Error {
  status:string
  constructor(status:string) {
    super(status)
    this.status = status
  }
}
const refuse = (status:string):never => { throw new Status(status) }
const isObject = (v:unknown):v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const bare = (command:string) => /^[\w.-]+$/.test(command)

// A bare node, npx, uvx or program name resolves through PATH exactly as a typed
// command does: no shell, and npx becomes node.exe with npx-cli.js. The result is
// bound into the revision, so a PATH change between review and use reads as stale.
function resolveBare(command:string, args:unknown, cwd:unknown) {
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string') || cwd !== undefined && typeof cwd !== 'string')
    return { status:'invalid' } as const
  try { return resolveProgram(command, args as string[], cwd as string | undefined) }
  catch { return { status:'unavailable' } as const }
}

function launch(cfg:z.output<typeof stdioConfig>) {
  const args = cfg.args ?? []
  if (!bare(cfg.command)) return { command:cfg.command, args, cwd:cfg.cwd ?? dirname(cfg.command) }
  const result = resolveBare(cfg.command, args, cfg.cwd)
  if (result.status === 'unavailable') refuse('unavailable')
  if (result.status !== 'ok') refuse('unsafe')
  const { command, args:argv, cwd } = (result as Extract<typeof result, { status:'ok' }>).source
  return { command, args:argv, cwd }
}

// Manual or hand-edited stdio servers always get a throwaway home. Only a reviewed
// library snapshot that itself ran without one may keep isolated_home:false.
function isolationAllowed(cfg:LocalMcpConfig) {
  if (!('command' in cfg) || cfg.isolated_home !== false) return true
  if (!cfg.library) return false
  try {
    const snap = snapshot(cfg.library.id, cfg.library.digest)
    return !!snap && !snap.source.isolatedHome
  } catch { return false }
}

// Build the reviewed-spec form. Shape errors are 'invalid'; launch, URL or secret
// restrictions are 'unsafe'. Never touches the disk.
function toSource(name:string, cfg:LocalMcpConfig, withTools:boolean) {
  const namespace = cfg.namespace ?? identifiers(name).namespace
  if (namespace === 'ilson' || namespace.includes('__') || namespace.endsWith('_')) refuse('invalid')
  const tools = cfg.enabled_tools?.map((tool):string | FixedTool => {
    const pin = cfg.fixed_tools?.[tool]
    return pin ? { name:tool, description:pin.description, input:pin.input,
      ...(pin.result_sha256 && { resultSha256:pin.result_sha256 }) } : tool
  })
  if (cfg.enabled_tools && new Set(cfg.enabled_tools).size !== cfg.enabled_tools.length) refuse('invalid')
  if (Object.keys(cfg.fixed_tools ?? {}).some(tool => !cfg.enabled_tools?.includes(tool))) refuse('invalid')
  if (cfg.idle_seconds !== undefined && !cfg.reuse || cfg.png_max_edge !== undefined && !cfg.png) refuse('invalid')
  const timeoutMs = cfg.tool_timeout_sec === undefined ? undefined : Math.round(cfg.tool_timeout_sec * 1000)
  const base = {
    namespace, summary:cfg.description ?? name,
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(cfg.reuse !== undefined && { reuse:cfg.reuse }),
    ...(cfg.idle_seconds !== undefined && { idleSeconds:cfg.idle_seconds }),
    ...(cfg.png !== undefined && { png:cfg.png }),
    ...(cfg.png_max_edge !== undefined && { pngMaxEdge:cfg.png_max_edge }),
    isolatedHome:cfg.isolated_home ?? true,
    ...(withTools && tools && { tools }),
  }
  let source:unknown
  if ('command' in cfg) {
    if (!isolationAllowed(cfg)) refuse('unsafe')
    const { command, args, cwd } = launch(cfg)
    if (!local(command) || !/\.exe$/i.test(command) || shells.test(basename(command)) || !local(cwd) ||
        args.some(a => /[\0\r\n]/.test(a) || credential.test(a))) refuse('unsafe')
    if ((cfg.isolated_env || cfg.assets) && !base.isolatedHome) refuse('invalid')
    source = { ...base, command, args, cwd,
      ...(cfg.isolated_env && { isolatedEnv:cfg.isolated_env }), ...(cfg.assets && { assets:cfg.assets }) }
  } else if ('url' in cfg) {
    try { endpoint(cfg.url) } catch { refuse('unsafe') }
    if (cfg.oauth !== undefined && cfg.env_http_headers) refuse('invalid')
    const auth = cfg.oauth !== undefined ? { oauth:cfg.oauth }
      : cfg.env_http_headers && { apiKeyEnv:cfg.env_http_headers['x-api-key'] }
    source = { ...base, http:{ url:cfg.url, ...(auth && { auth }) } }
  } else source = { ...base, http:{ appSandbox:true } }
  const full = withTools && tools
  const schema:z.ZodType = 'command' in cfg ? full ? serverSpec : serverSpec.omit({ tools:true })
    : full ? httpServerSpec : httpServerSpec.omit({ tools:true })
  const parsed = schema.safeParse(source)
  if (!parsed.success) refuse(parsed.error.issues.some(i => i.path[0] === 'http') ? 'unsafe' : 'invalid')
  return parsed.data as ServerSource
}

// Lossless inverse of toSource for a reviewed snapshot. Explicit values only.
function toConfig(source:ServerSource, library?:{ id:string, digest:string }):LocalMcpConfig {
  const fixedTools = Object.fromEntries(source.tools.filter(t => typeof t !== 'string').map(t => [t.name, {
    description:t.description, input:t.input, ...(t.resultSha256 && { result_sha256:t.resultSha256 }) }]))
  const transport:Record<string,unknown> = 'command' in source
    ? { command:source.command, args:source.args, cwd:source.cwd }
    : 'appSandbox' in source.http ? { app_sandbox:true }
    : { url:source.http.url, ...(source.http.auth && ('oauth' in source.http.auth ? { oauth:source.http.auth.oauth }
      : { env_http_headers:{ 'x-api-key':source.http.auth.apiKeyEnv } })) }
  return config.parse({
    ...transport, enabled:true, description:source.summary, namespace:source.namespace,
    enabled_tools:source.tools.map(t => typeof t === 'string' ? t : t.name),
    ...(Object.keys(fixedTools).length && { fixed_tools:fixedTools }),
    ...(source.timeoutMs !== undefined && { tool_timeout_sec:source.timeoutMs / 1000 }),
    ...(source.reuse !== undefined && { reuse:source.reuse }),
    ...(source.idleSeconds !== undefined && { idle_seconds:source.idleSeconds }),
    ...(source.png !== undefined && { png:source.png }),
    ...(source.pngMaxEdge !== undefined && { png_max_edge:source.pngMaxEdge }),
    isolated_home:!!source.isolatedHome,
    ...('isolatedEnv' in source && source.isolatedEnv && { isolated_env:source.isolatedEnv }),
    ...('assets' in source && source.assets && { assets:source.assets }),
    ...(library && { library }),
  })
}

// Absent and false flags behave identically at runtime.
function canonical(source:ServerSource) {
  const copy:Record<string,unknown> = { ...source }
  for (const key of ['reuse','png','isolatedHome']) if (!copy[key]) delete copy[key]
  return copy
}
const sameSource = (a:ServerSource, b:ServerSource) => isDeepStrictEqual(canonical(a), canonical(b))

function present(source:ServerSource) {
  if ('http' in source) return true
  return statSync(source.command, { throwIfNoEntry:false })?.isFile() === true &&
    statSync(source.cwd, { throwIfNoEntry:false })?.isDirectory() === true
}

// ---- Library snapshots (read-only) ------------------------------------------------

const item = z.strictObject({
  label:z.string().regex(catalogLabel), kind:z.enum(['skills','mcp']), created:z.int().positive(),
  count:z.int().positive(), digest:sha,
})
type Snapshot = { id:string, label:string, created:number, digest:string, source:ServerSource }
// Library folders are immutable once item.json exists. Revalidate the cached
// parse only by the manifest file identity so a listing never rehashes 4 MiB files.
const cache = new Map<string, { stamp:string, snapshot:Snapshot }>()

function libraryRoot() {
  const root = join(homePath(), 'library')
  const stat = lstatSync(root, { throwIfNoEntry:false })
  return stat?.isDirectory() ? root : undefined
}

// Returns undefined for anything absent, incomplete or still being written.
// Throws Status('stale') only for a complete item with a different digest.
function snapshot(id:string, digest?:string, full = false):Snapshot | undefined {
  const root = libraryRoot()
  if (!root || !uuid.safeParse(id).success) return
  const dir = join(root, id)
  if (!lstatSync(dir, { throwIfNoEntry:false })?.isDirectory()) return
  const info = join(dir, 'item.json')
  const file = join(dir, 'manifest.json')
  const infoStat = lstatSync(info, { throwIfNoEntry:false, bigint:true })
  const fileStat = lstatSync(file, { throwIfNoEntry:false, bigint:true })
  if (!infoStat?.isFile() || !fileStat?.isFile() || fileStat.nlink !== 1n) return
  const stamp = [infoStat.ino, infoStat.size, infoStat.mtimeNs, fileStat.ino, fileStat.size, fileStat.mtimeNs].join(':')
  const hit = cache.get(id)
  if (hit?.stamp === stamp && !full) {
    if (digest && hit.snapshot.digest !== digest) refuse('stale')
    return hit.snapshot
  }
  let meta:z.output<typeof item>
  try { meta = item.parse(JSON.parse(readFileSync(info, 'utf8'))) } catch { return }
  if (meta.kind !== 'mcp') return
  if (digest && meta.digest !== digest) refuse('stale')
  let manifest:Manifest
  try { manifest = readManifest(file, meta.digest) } catch { return }
  if (manifest.format !== 1 || manifest.servers.length !== 1 || manifest.bundles.length) return
  if (full) try { entriesOf(manifest) } catch { return }
  const source = manifest.servers[0]!.source
  const result = { id, label:meta.label, created:meta.created, digest:meta.digest, source }
  cache.set(id, { stamp, snapshot:result })
  return result
}

// ---- mcp.json storage -------------------------------------------------------------

type Doc = { exists:boolean, top:Record<string,unknown>, servers:Map<string,unknown>, imported:string[] }
const file = () => join(homePath(), 'mcp.json')
function revisionOf(name:string, entry:unknown) {
  if (!isObject(entry) || typeof entry.command !== 'string' || !bare(entry.command)) return hash(JSON.stringify([name, entry]))
  const result = resolveBare(entry.command, entry.args ?? [], entry.cwd)
  return hash(JSON.stringify([name, entry, result.status === 'ok' ? result.source : result.status]))
}

function load():Doc {
  const path = file()
  const stat = lstatSync(path, { throwIfNoEntry:false, bigint:true })
  if (!stat) return { exists:false, top:{}, servers:new Map(), imported:[] }
  if (!stat.isFile() || stat.nlink !== 1n) refuse('unavailable')
  if (stat.size > BigInt(maxBytes)) refuse('malformed')
  let top:unknown
  try { top = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, '')) } catch { refuse('malformed') }
  if (!isObject(top)) return refuse('malformed')
  const servers = top.mcpServers ?? {}
  const ilson = top.ilson ?? {}
  if (!isObject(servers) || !isObject(ilson)) refuse('malformed')
  const imported = (ilson as Record<string,unknown>).imported ?? []
  if (!Array.isArray(imported) || imported.some(id => !uuid.safeParse(id).success)) refuse('malformed')
  const entries = Object.entries(servers as object)
  if (entries.length > maxServers) refuse('malformed')
  return { exists:true, top, servers:new Map(entries), imported:imported as string[] }
}

function save(doc:Doc) {
  const path = file()
  if (doc.servers.size > maxServers) refuse('limit')
  const ilson = isObject(doc.top.ilson) ? doc.top.ilson : {}
  const out = Object.fromEntries([...Object.entries(doc.top).filter(([k]) => k !== 'mcpServers' && k !== 'ilson'),
    ['mcpServers', Object.fromEntries(doc.servers)], ['ilson', { ...ilson, imported:[...new Set(doc.imported)] }]])
  const text = JSON.stringify(out, null, 2) + '\n'
  if (Buffer.byteLength(text) > maxBytes) refuse('limit')
  const temporary = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temporary, text, { flag:'wx', mode:0o600 })
  try {
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, path); return }
      catch (e) {
        if (attempt >= 4 || !['EPERM','EBUSY','EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
      }
    }
  } finally { try { unlinkSync(temporary) } catch { /* renamed */ } }
}

// Cross-process writer lock. Readers never take it; every writer re-reads under it.
function locked<T>(change:(doc:Doc) => T):T {
  const lock = file() + '.lock'
  mkdirSync(homePath(), { recursive:true })
  const until = Date.now() + 2000
  let fd:number | undefined
  while (fd === undefined) {
    try { fd = openSync(lock, 'wx') }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') refuse('unavailable')
      const age = Date.now() - (lstatSync(lock, { throwIfNoEntry:false })?.mtimeMs ?? Date.now())
      if (age > 30_000) { try { unlinkSync(lock) } catch { /* another writer took over */ } continue }
      if (Date.now() >= until) refuse('unavailable')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try { return change(load()) }
  finally {
    closeSync(fd)
    try { unlinkSync(lock) } catch { /* already broken as stale */ }
  }
}

async function guarded(run:() => LocalMcpResult | Promise<LocalMcpResult>):Promise<LocalMcpResult> {
  try { return await run() }
  catch (e) {
    if (e instanceof Status) return { status:e.status }
    if (e instanceof z.ZodError) return { status:'invalid' }
    return { status:'unavailable' }
  }
}

function entryOf(doc:Doc, name:string, revision:string) {
  if (!doc.servers.has(name)) refuse('not-found')
  const entry = doc.servers.get(name)
  if (revisionOf(name, entry) !== revision) refuse('stale')
  return entry
}

function parsed(name:string, entry:unknown) {
  const cfg = config.safeParse(entry)
  if (!cfg.success || !catalogLabel.test(name)) return refuse('invalid')
  return cfg.data
}

const namespaceOf = (name:string, entry:unknown) => {
  const ns = isObject(entry) && typeof entry.namespace === 'string' ? entry.namespace : undefined
  return ns ?? (catalogLabel.test(name) ? identifiers(name).namespace : undefined)
}
const namespaceTaken = (doc:Doc, name:string, ns:string, except?:string) =>
  [...doc.servers].some(([other, entry]) => other !== name && other !== except && namespaceOf(other, entry) === ns)

// The policy worker reads the same validated settings as the owner. Merely
// listing tools must never contact a remote endpoint or launch a program.
export function enabledServers(excluded:ReadonlySet<string>) {
  const doc = load()
  const result: {name:string, source:ServerSource, reviewed?:Manifest}[] = []
  const root = libraryRoot()
  const byNamespace = new Map<string,Snapshot[]>()
  for (const id of root ? readdirSync(root) : []) {
    try {
      const snap = snapshot(id)
      if (!snap) continue
      const group = byNamespace.get(snap.source.namespace) ?? []
      group.push(snap)
      byNamespace.set(snap.source.namespace,group)
    } catch { /* a damaged copy cannot supply a tool schema */ }
  }
  for (const [name,entry] of doc.servers) {
    if (excluded.has(name)) continue
    try {
      const cfg = parsed(name,entry)
      if (cfg.enabled===false) continue
      const source = toSource(name,cfg,true)
      if (!present(source) || namespaceTaken(doc,name,source.namespace)) continue
      const candidates = byNamespace.get(source.namespace) ?? []
      const match = candidates.filter(s=>sameSource(source,s.source) &&
        (!cfg.library || (cfg.library.id===s.id && cfg.library.digest===s.digest)))
        .sort((a,b)=>b.created-a.created)[0]
      const reviewed = match && root ? readManifest(join(root,match.id,'manifest.json'),match.digest) : undefined
      result.push({name,source,reviewed})
    } catch { /* ignore invalid or unavailable settings individually */ }
  }
  return result
}

function changed(cfg:LocalMcpConfig, name:string) {
  if (!cfg.library) return false
  try {
    const snap = snapshot(cfg.library.id, cfg.library.digest)
    return !snap || !sameSource(toSource(name, cfg, true), snap.source)
  } catch { return true }
}

// Hand-edited entries may contain values that must never reach a page or log.
function redact(value:unknown, key = ''):unknown {
  if (secretKey.test(key)) return '[redacted]'
  if (typeof value === 'string') return credential.test(value) ? '[redacted]' : value
  if (Array.isArray(value)) return value.map(v => redact(v))
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]))
  return value
}

function quote(args:string[]) {
  return args.map(a => !a || /[\s"]/.test(a) ? '"' + a.replaceAll('"', '\\"') + '"' : a).join(' ')
}

// ---- Publishing and migration ---------------------------------------------------

function publishable(snap:Snapshot) {
  const cfg = toConfig(snap.source, { id:snap.id, digest:snap.digest })
  // Refuse rather than store an approximation of the reviewed snapshot.
  if (!sameSource(toSource(snap.label, cfg, true), snap.source)) refuse('unsafe')
  return cfg
}

const publishInput = z.strictObject({ id:uuid, digest:sha,
  replace:z.record(z.string().regex(catalogLabel), sha).optional() })

export async function publishMcp(input:{ id:string, digest:string, replace?:Record<string,string> }):Promise<LocalMcpResult> {
  return guarded(() => {
    const { id, digest, replace } = publishInput.parse(input)
    const snap = snapshot(id, digest, true) ?? refuse('not-found')
    const cfg = publishable(snap)
    return locked(doc => {
      const name = snap.label
      const added:string[] = [], skipped:string[] = []
      const current = doc.servers.has(name) ? doc.servers.get(name) : undefined
      const approved = current !== undefined && replace?.[name] === revisionOf(name, current)
      if (current !== undefined && !approved || namespaceTaken(doc, name, cfg.namespace!)) skipped.push(name)
      else {
        doc.servers.set(name, cfg)
        added.push(name)
      }
      doc.imported.push(id)
      save(doc)
      return { status:'ok', added, skipped }
    })
  })
}

function libraryItems(known:Set<string>) {
  const root = libraryRoot()
  if (!root) return []
  const items:Snapshot[] = []
  let names:string[]
  try { names = readdirSync(root) } catch { return [] }
  for (const id of names) {
    if (!uuid.safeParse(id).success || known.has(id)) continue
    // Reviews of servers that are already local leave this marker before item.json appears.
    if (lstatSync(join(root, id, 'local-review'), { throwIfNoEntry:false })) continue
    try {
      const snap = snapshot(id, undefined, true)
      if (snap) items.push(snap)
    } catch { /* busy or incomplete: retry on the next migration */ }
  }
  return items.sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : 1))
}

function migrate() {
  const none = { status:'ok', added:[], skipped:[] }
  // A fresh home stays untouched: no library, no file, no lock.
  if (!libraryRoot()) return (load(), none)
  const pending = libraryItems(new Set(load().imported))
  if (!pending.length) return none
  return locked(doc => {
    const known = new Set(doc.imported)
    const fresh = pending.filter(s => !known.has(s.id))
    if (!fresh.length) return { status:'ok', added:[], skipped:[] }
    const added:string[] = [], skipped:string[] = []
    const claimed = new Set<string>()
    for (const snap of fresh) {
      doc.imported.push(snap.id)
      const name = snap.label
      let cfg:LocalMcpConfig
      try { cfg = publishable(snap) } catch { skipped.push(name); continue }
      const current = doc.servers.get(name)
      if (claimed.has(name)) { skipped.push(name); continue }
      claimed.add(name)
      if (current === undefined) {
        if (namespaceTaken(doc, name, cfg.namespace!)) skipped.push(name)
        else { doc.servers.set(name, cfg); added.push(name) }
        continue
      }
      // Newest wins only over an unmodified, older library copy. Keep the owner's on/off choice.
      const old = config.safeParse(current)
      const previous = old.success && old.data.library ? (() => {
        try { return snapshot(old.data.library.id, old.data.library.digest) } catch { return undefined }
      })() : undefined
      if (old.success && previous && previous.id !== snap.id && previous.created < snap.created &&
          !changed(old.data, name) && !namespaceTaken(doc, name, cfg.namespace!)) {
        doc.servers.set(name, { ...cfg, enabled:old.data.enabled ?? true })
        added.push(name)
      } else if (!(old.success && old.data.library?.id === snap.id)) skipped.push(name)
    }
    // Library ids are never reused. Forget the ones whose folder is gone for good.
    const root = libraryRoot()
    if (root) doc.imported = doc.imported.filter(id => lstatSync(join(root, id), { throwIfNoEntry:false }))
    save(doc)
    return { status:'ok', added, skipped:[...new Set(skipped)] }
  })
}

// ---- Owner steps --------------------------------------------------------------------

const ref = z.strictObject({ name:z.string().min(1).max(256), revision:sha })

function list() {
  const doc = load()
  const items = [...doc.servers].map(([name, entry]) => {
    const revision = revisionOf(name, entry)
    const raw = isObject(entry) ? entry : {}
    const libraryId = isObject(raw.library) && uuid.safeParse(raw.library.id).success ? raw.library.id as string : undefined
    const base = { name, revision, enabled:raw.enabled !== false, ...(libraryId && { libraryId }) }
    try {
      const cfg = parsed(name, entry)
      const source = toSource(name, cfg, true)
      const target = 'command' in source ? quote([source.command, ...source.args]) + '\n' + source.cwd
        : 'appSandbox' in source.http ? 'AppSandbox' : source.http.url
      const oauth = 'http' in source && 'url' in source.http && source.http.auth && 'oauth' in source.http.auth
        ? source.http.auth.oauth : undefined
      return { ...base, namespace:source.namespace, transport:'command' in source ? 'stdio' as const : 'http' as const, target,
        tools:cfg.enabled_tools ?? [], changed:changed(cfg, name), valid:present(source), ...(oauth && { oauth }) }
    } catch {
      return { ...base, transport:'url' in raw || 'app_sandbox' in raw ? 'http' as const : 'stdio' as const,
        target:'', tools:[], changed:!!libraryId, valid:false }
    }
  })
  return { status:'ok', file:file(), items }
}

async function test(input:unknown) {
  const { name, revision } = ref.parse(input)
  const doc = load()
  const source = toSource(name, parsed(name, entryOf(doc, name, revision)), false)
  if (revisionOf(name, doc.servers.get(name)) !== revision) refuse('stale')
  if (!present(source)) refuse('unavailable')
  try {
    const tools = await discoverMcp(source as Parameters<typeof discoverMcp>[0])
    return { status:'ok', tools:tools.map(t => t.name) }
  } catch { return { status:'failed' } }
}

const saveInput = z.strictObject({ name:z.string().regex(catalogLabel), revision:sha.optional(), config:z.unknown() })

function store(input:unknown) {
  const { name, revision, config:raw } = saveInput.parse(input)
  if (!isObject(raw)) refuse('invalid')
  const cfg = config.parse(raw)
  return locked(doc => {
    const exists = doc.servers.has(name)
    if (revision === undefined && exists) refuse('exists')
    const current = revision === undefined ? undefined : entryOf(doc, name, revision)
    // Provenance is managed. Keep it on edits, never let an edit invent or swap it.
    const library = isObject(current) && isObject(current.library) ? current.library : undefined
    if (cfg.library && !isDeepStrictEqual(cfg.library, library)) refuse('invalid')
    const next = { ...cfg, ...(library && { library }) } as LocalMcpConfig
    // Validate without running anything. A program that is not installed yet may still be saved.
    try { toSource(name, next, true) }
    catch (e) { if (!(e instanceof Status && e.status === 'unavailable')) throw e }
    if (namespaceTaken(doc, name, next.namespace ?? identifiers(name).namespace)) refuse('conflict')
    doc.servers.set(name, next)
    if (!exists && doc.servers.size > maxServers) refuse('limit')
    save(doc)
    return { status:'ok', revision:revisionOf(name, next) }
  })
}

export async function localMcp(step:string, input:unknown = {}):Promise<LocalMcpResult> {
  return guarded(async () => {
    switch (step) {
      case 'migrate': z.strictObject({}).parse(input); return migrate()
      case 'list': z.strictObject({}).parse(input); return list()
      case 'get': {
        const { name, revision } = ref.parse(input)
        return { status:'ok', config:redact(entryOf(load(), name, revision)) }
      }
      case 'test': return test(input)
      case 'save': return store(input)
      case 'toggle': {
        const { name, revision, enabled } = ref.extend({ enabled:z.boolean() }).parse(input)
        return locked(doc => {
          const entry = entryOf(doc, name, revision)
          if (!isObject(entry)) refuse('invalid')
          const next = { ...(entry as object), enabled }
          doc.servers.set(name, next)
          save(doc)
          return { status:'ok', revision:revisionOf(name, next) }
        })
      }
      case 'remove': {
        const { name, revision } = ref.parse(input)
        return locked(doc => {
          entryOf(doc, name, revision)
          doc.servers.delete(name)
          save(doc)
          return { status:'ok' }
        })
      }
      case 'source': {
        const { name, revision } = ref.parse(input)
        const doc = load()
        const cfg = parsed(name, entryOf(doc, name, revision))
        if (cfg.enabled === false) refuse('disabled')
        const full = toSource(name, cfg, true)
        if (revisionOf(name, doc.servers.get(name)) !== revision) refuse('stale')
        if (!present(full)) refuse('unavailable')
        const { tools, ...source } = full as ServerSource & { tools?:ServerSource['tools'] }
        return { status:'ok', source, tools:cfg.enabled_tools ? tools : undefined }
      }
      default: return { status:'invalid' }
    }
  })
}

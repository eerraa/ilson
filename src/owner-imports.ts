// Local owner tools only. Inspect fixed user locations without starting any servers.
// Never return a raw profile, inherited environment, token or OAuth storage path.
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as toml } from 'smol-toml'
import { identifiers, importableArgs, resolveCommand, resolveProgram } from './owner-command.ts'
import { z } from 'zod'
import { serverSpec, httpServerSpec } from './core/catalog.ts'
import { listSkillFolders } from './worker/skill-runtime.ts'
import { hash } from './worker/protocol.ts'

const skillDirs = [
  ['shared','Codex · .agents','.agents/skills'], ['codex','Codex','.codex/skills'],
  ['claude','Claude Code','.claude/skills'], ['pi','Pi','.pi/agent/skills'],
  ['antigravity','Antigravity','.gemini/config/skills'],
  ['antigravity-cli','Antigravity CLI','.gemini/antigravity-cli/skills'],
  ['antigravity-legacy','Antigravity','.gemini/antigravity/skills'],
  ['gemini','Gemini CLI','.gemini/skills'], ['cursor','Cursor','.cursor/skills'],
  ['windsurf','Windsurf','.codeium/windsurf/skills'], ['opencode','OpenCode','.config/opencode/skills'],
] as const
// Native user configuration only. MCP Panel is not an import source, not even optionally.
const configs = [
  ['Codex',['.codex/config.toml']], ['Claude Code',['.claude.json']],
  // The current Antigravity location wins over the legacy one for the same server ID.
  ['Antigravity',['.gemini/config/mcp_config.json','.gemini/antigravity/mcp_config.json']],
  ['Pi',['.pi/agent/mcp.json']],
] as const
type Profile = typeof configs[number][0]

function skillFolders() {
  const items = []
  for (const [id,label,relative] of skillDirs) {
    const root = join(homedir(),relative)
    try {
      if (!lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) continue
      const count = listSkillFolders(root,new Map()).length
      if (count) items.push({id,label,root,count})
    } catch { /* Unavailable folders remain accessible via manual entry. */ }
  }
  return {items}
}
const names = z.array(z.string().min(1).max(256)).max(4096)
const local = z.string().max(256).regex(/^[a-z]:[\\/][^\0\r\n]+$/i)
const common = {
  enabled:z.boolean().optional(), disabled:z.boolean().optional(), description:z.string().optional(),
  startup_timeout_sec:z.number().positive().optional(), tool_timeout_sec:z.number().positive().optional(),
  enabled_tools:names.optional(), disabled_tools:names.optional(),
}
// Entries with an inherited environment are blocked before this point.
const serverConfig = z.union([
  z.strictObject({ ...common, type:z.literal('stdio').optional(), command:z.string().min(1).max(256), args:z.array(z.string()).max(64).default([]),
    cwd:local.optional(), env:z.strictObject({}).optional() }),
  z.strictObject({ ...common, type:z.enum(['http','streamable-http','streamableHttp']).optional(), url:z.string(), env_http_headers:z.strictObject({'x-api-key':z.string()}).optional() }),
])
const stdio = serverSpec.omit({tools:true})
const http = httpServerSpec.omit({tools:true})
type ImportedSource = z.output<typeof stdio> | z.output<typeof http>
type Item = {
  profile:Profile, id:string, ref:string, label:string, namespace:string,
  transport:'stdio'|'http', target:string, equivalent?:string,
  blocked?:'disabled'|'unsupported'|'unavailable'|'credentials'|'command',
}
type Candidate = { item:Item, source?:ImportedSource, allows?:(tool:string)=>boolean }

// A registration that routes to MCP Panel is a gateway, not one of the user's servers.
function panelGateway(id:string, raw:unknown) {
  if (/^mcp[-_.]?panel$/i.test(id)) return true
  if (!raw || typeof raw !== 'object') return false
  const fields = raw as Record<string,unknown>
  const strings = [fields.command,fields.url,fields.serverUrl,fields.cwd,...(Array.isArray(fields.args) ? fields.args : [])]
  return strings.some(v=>typeof v === 'string' && /mcp[-_.]?panel/i.test(v))
}

function candidate(profile:Profile, id:string, raw:unknown):Candidate {
  const {label,namespace} = identifiers(id)
  const item:Item = { profile, id, ref:hash(JSON.stringify([profile,id])), label, namespace, transport:'stdio', target:'' }
  const block = (blocked:Item['blocked']) => ({item:{...item,blocked}})
  try {
    const fields = {...z.record(z.string(),z.unknown()).parse(raw)}
    if (fields.enabled === false || fields.disabled === true) return block('disabled')
    if (['headers','http_headers','bearer_token_env_var','env_vars','oauth'].some(k=>k in fields) ||
        fields.env && Object.keys(fields.env).length) return block('credentials')
    // Native spellings of the common fields.
    if (typeof fields.serverUrl === 'string' && !('url' in fields)) {
      fields.url = fields.serverUrl
      delete fields.serverUrl
    }
    if (profile === 'Antigravity' && 'disabledTools' in fields && !('disabled_tools' in fields)) {
      fields.disabled_tools = fields.disabledTools
      delete fields.disabledTools
    }
    if (profile === 'Pi') {
      if (fields.exposure === 'direct') delete fields.exposure
      if (typeof fields.timeout === 'number' && !('tool_timeout_sec' in fields)) {
        fields.tool_timeout_sec = fields.timeout
        delete fields.timeout
      }
    }
    const cfg = serverConfig.parse(fields)
    const allows = (name:string) => (!cfg.enabled_tools || cfg.enabled_tools.includes(name)) && !cfg.disabled_tools?.includes(name)
    const settings = { namespace, summary:(profile + ' · ' + id).slice(0,300), isolatedHome:true,
      ...(cfg.tool_timeout_sec && {timeoutMs:Math.min(90000,Math.ceil(1000*cfg.tool_timeout_sec))}) }
    let source:ImportedSource
    if ('url' in cfg) {
      const auth = cfg.env_http_headers && {apiKeyEnv:cfg.env_http_headers['x-api-key']}
      const url = new URL(cfg.url).href
      source = http.parse({...settings,http:{url,...(auth && {auth})}})
      item.transport = 'http'
      item.target = url
    } else {
      // Only non-secret launch forms are portable. Do not copy arbitrary arguments or env.
      if (!importableArgs(cfg.command,cfg.args)) return block('command')
      const result = resolveProgram(cfg.command,cfg.args,cfg.cwd)
      if (result.status !== 'ok') return block(result.status === 'unavailable' ? 'unavailable' : 'unsupported')
      source = stdio.parse({...settings,...result.source})
      item.target = result.item.target
    }
    // Pin the resolved executable as well as the profile. PATH may change between CLI invocations.
    item.ref = hash(JSON.stringify([profile,id,raw,source]))
    // The same URL can use different accounts or tool policies. Only hint at
    // a duplicate when the actual launch and allowed tool sets agree.
    item.equivalent = hash(JSON.stringify([id,{...source,summary:undefined},cfg.enabled_tools,cfg.disabled_tools]))
    return {item,source,allows}
  } catch { return block('unsupported') }
}

// Read-only: inspect the fixed native files. Nothing is started and no env value leaves this module.
function scan() {
  const profiles:{profile:Profile,count:number,available:number}[] = []
  const rows:Candidate[] = []
  const issues:string[] = []
  const issue = (profile:string) => { if (!issues.includes(profile)) issues.push(profile) }
  for (const [profile,paths] of configs) {
    let detected = false
    const seen = new Set<string>()
    const found:Candidate[] = []
    for (const path of paths) {
      const file = join(homedir(),path)
      try {
        const stat = lstatSync(file,{throwIfNoEntry:false})
        if (!stat) continue
        detected = true
        if (!stat.isFile() || stat.size > 2*1024*1024) { issue(profile); continue }
        const text = readFileSync(file,'utf8').replace(/^\uFEFF/, '')
        const isToml = path.endsWith('.toml')
        const data = z.record(z.string(),z.unknown()).parse(isToml ? toml(text,{unsafeKeyBehaviour:'throw'}) : JSON.parse(text))
        const servers = Object.entries(z.record(z.string(),z.unknown()).parse(data[isToml ? 'mcp_servers' : 'mcpServers'] ?? {}))
        if (servers.length > 512) issue(profile)
        for (const [id,raw] of servers.slice(0,512)) {
          if (panelGateway(id,raw)) continue
          if (!/^[\w.-]{1,100}$/.test(id)) { issue(profile); continue }
          if (seen.has(id)) continue
          seen.add(id)
          found.push(candidate(profile,id,raw))
        }
      } catch { issue(profile) }
    }
    if (!detected) continue
    profiles.push({profile,count:found.length,available:found.filter(row=>!row.item.blocked).length})
    rows.push(...found)
  }
  return {profiles,rows,issues}
}

export function ownerImports(step:string,input?:unknown) {
  if (step === 'skills') return skillFolders()
  if (step === 'command') return resolveCommand(input)
  if (step === 'mcp') {
    const {profiles,rows,issues} = scan()
    return {profiles,items:rows.map(row=>row.item),issues}
  }
  throw new Error('Unknown import')
}

// Re-read before discovery and again before review. A changed source requires
// the operator to see the new destination and make a fresh selection.
export function importedSource(ref:string) {
  for (const row of scan().rows) {
    if (row.item.ref === ref && row.source && row.allows) return {source:row.source,allows:row.allows}
  }
}

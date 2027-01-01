// Where a catalog wizard gets its source from: a pasted URL or launch command, servers set up directly in the agent
// environments on this PC (Codex, Claude Code, Antigravity, Pi), and skill folders found on this PC. Reading any of them
// lists names and targets only; it never runs a server, never connects and never installs anything. A pasted
// command is resolved to the real program on this PC without running it. The wizard asks again, showing the
// resolved target and its risk, before it runs or connects to anything.
import { T, num, count } from './i18n.js'
import { call, ApiError } from './api.js'
import { h, facts, noteBox } from './dom.js'
import { OperatorError, expectOk, errorText, isLocalPath } from './model.js'

// ---------- suggested names ----------

// A suggestion only: lowercase ASCII letters and digits joined by sep, starting with a letter.
function slug(text, sep, max) {
  const out = String(text ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, sep).replace(/^[^a-z]+/, '')
  return out.slice(0, max).replace(sep === '_' ? /_+$/ : /-+$/, '')
}
export const suggestLabel = text => slug(text, '-', 40)
export function suggestNamespace(text) {
  const ns = slug(text, '_', 48)
  return ns === 'ilson' ? '' : ns
}
// C:\Users\me\.agents\skills -> agents-skills; D:\Private\part-check -> part-check
export function folderLabel(path) {
  const parts = String(path ?? '').trim().replace(/^"(.*)"$/, '$1').split(/[\\/]+/).filter(Boolean).slice(1)
  const last = parts.at(-1) ?? ''
  return suggestLabel(/^skills?$/i.test(last) && parts.length > 1 ? parts.at(-2) + '-' + last : last)
}
// notes -> notes-2 when "notes" is taken. Only a suggestion: the server still refuses a name already registered.
export function uniqueLabel(base, used) {
  if (!base || !used?.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = '-' + i
    const candidate = base.slice(0, 40 - suffix.length).replace(/-+$/, '') + suffix
    if (!used.has(candidate)) return candidate
  }
  return base
}
// https://mcp.context7.com/mcp -> context7; http://127.0.0.1:3845/mcp -> local-3845
const GENERIC_HOST = new Set(['mcp', 'www', 'api', 'server', 'servers', 'app', 'gateway', 'remote'])
export function hostLabel(address) {
  let u
  try { u = new URL(address) } catch { return '' }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':')) return suggestLabel('local ' + (u.port || ''))
  const parts = host.split('.').filter(Boolean)
  if (parts.length > 1) parts.pop()
  const useful = parts.filter(p => !GENERIC_HOST.has(p))
  return suggestLabel((useful.length ? useful : parts).at(-1) ?? '')
}
// The one-line purpose agents see. Plain English: it goes into the manifest, not this screen.
export const summaryFor = label => label ? `${label} MCP tools` : ''

// ---------- pasted URL or command ----------

// Splits a command line the way most READMEs write it: spaces separate, "double" or 'single' quotes group,
// \" is a quote inside double quotes. Only for display, names and risk: the host parses the line it resolves.
export function tokens(line) {
  const out = []
  let cur = '', quote = '', any = false
  const text = String(line ?? '')
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\' && quote === '"' && text[i + 1] === '"') { cur += '"'; i++ }
      else if (c === quote) quote = ''
      else cur += c
    } else if (c === '"' || c === "'") { quote = c; any = true }
    else if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false }
    else { cur += c; any = true }
  }
  if (cur || any) out.push(cur)
  return out
}
// Double quotes around anything with a space or a quote of either kind: "C:\Users\O'Neil\x.js" stays one argument.
export const quoteArg = arg => arg === '' ? '""' : /[\s"']/.test(arg) ? '"' + arg.replace(/"/g, '\\"') + '"' : arg
export const commandLine = parts => parts.map(quoteArg).join(' ')

// A pasted JSON config: { "mcpServers": { "name": {...} } }, { "servers": {...} } or a single { "command" | "url" }.
// Only what a launch line or URL can carry is taken. Anything else (env, headers, cwd, tool filters, disabled flags)
// is refused with the fields to remove, so the server that runs is never a different config from the one pasted.
const JSON_KEYS = new Set(['command', 'args', 'url', 'serverUrl', 'httpUrl', 'type', 'transport', 'description', 'name'])
const JSON_TYPES = new Set(['stdio', 'http', 'streamable-http', 'streamableHttp', 'streamable_http'])
const emptyObject = v => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0
function fromJson(text) {
  let data
  try { data = JSON.parse(text) } catch {
    return { kind: 'bad', problem: T('JSON을 읽을 수 없습니다. 설정 전체를 그대로 붙여넣거나 실행 명령 한 줄만 넣으세요.',
      'The JSON cannot be read. Paste the whole config as is, or just the one-line launch command.') }
  }
  let name = '', cfg = data
  const map = [data?.mcpServers, data?.servers, data?.mcp?.servers, data?.context_servers].find(m => m && typeof m === 'object' && !Array.isArray(m))
  if (map) {
    const entries = Object.entries(map).filter(([, v]) => v && typeof v === 'object')
    if (entries.length !== 1) return { kind: 'bad', problem: entries.length ? T(`JSON에 서버가 ${num(entries.length)}개 있습니다. 서버 하나의 설정만 붙여넣으세요.`,
      `The JSON holds ${count(entries.length, 'server', 'servers')}. Paste the config of one server only.`) : T('JSON에서 서버를 찾지 못했습니다.', 'No server was found in the JSON.') }
    ;[name, cfg] = entries[0]
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { kind: 'bad', problem: T('JSON에서 서버를 찾지 못했습니다.', 'No server was found in the JSON.') }
  const extra = Object.keys(cfg).filter(k => !JSON_KEYS.has(k) && !((k === 'env' || k === 'headers') && emptyObject(cfg[k])))
  if (extra.length) return { kind: 'bad', name, problem: T(`JSON의 ${extra.join(', ')} 항목은 가져올 수 없습니다. 이 항목을 지우고 다시 붙여넣거나 고급 설정에서 직접 입력하세요. 환경 변수와 헤더의 비밀값은 일손에 넣지 않습니다.`,
    `The JSON field${extra.length > 1 ? 's' : ''} ${extra.join(', ')} cannot be imported. Remove ${extra.length > 1 ? 'them' : 'it'} and paste again, or enter the server under Advanced settings. Secrets in env or headers are never put into Ilson.`) }
  const kind = [cfg.type, cfg.transport].find(v => v !== undefined)
  if (kind !== undefined && !JSON_TYPES.has(kind)) return { kind: 'bad', name, problem: T(`JSON의 연결 방식 ‘${String(kind)}’은 지원하지 않습니다. stdio 또는 Streamable HTTP 서버만 추가할 수 있습니다.`,
    `The transport “${String(kind)}” in the JSON is not supported. Only stdio or Streamable HTTP servers can be added.`) }
  const address = [cfg.url, cfg.serverUrl, cfg.httpUrl].find(v => v !== undefined)
  if (kind !== undefined && (kind === 'stdio') !== (address === undefined)) return { kind: 'bad', name, problem: T(`JSON의 연결 방식 ‘${kind}’과 ${address === undefined ? '실행 명령' : '주소'}가 맞지 않습니다.`,
    `The transport “${kind}” in the JSON does not match its ${address === undefined ? 'command' : 'URL'}.`) }
  if (address !== undefined) {
    if (cfg.command !== undefined || cfg.args !== undefined) return { kind: 'bad', name, problem: T('JSON에 주소와 실행 명령이 함께 있습니다. 하나만 남기세요.', 'The JSON has both a URL and a command. Keep only one.') }
    if (typeof address !== 'string' || !/^https?:\/\/\S+$/i.test(address.trim())) return { kind: 'bad', name, problem: T('JSON의 주소가 http(s)://로 시작하지 않거나 공백이 있습니다.', 'The URL in the JSON does not start with http(s):// or contains spaces.') }
    return { kind: 'url', url: address.trim(), name, from: 'json' }
  }
  if (typeof cfg.command !== 'string' || !cfg.command.trim()) return { kind: 'bad', name, problem: T('JSON에 command나 url이 없습니다.', 'The JSON has no command or url.') }
  if (cfg.args !== undefined && (!Array.isArray(cfg.args) || cfg.args.some(a => typeof a !== 'string')))
    return { kind: 'bad', name, problem: T('JSON의 args는 문자열 목록이어야 합니다.', 'args in the JSON must be a list of strings.') }
  return { kind: 'command', line: commandLine([cfg.command.trim(), ...(cfg.args ?? [])]), name, from: 'json' }
}

// Flags of "claude mcp add" and the like that only choose where the entry is saved or how it is reached.
const CLI_FLAGS = new Map([['-s', 'scope'], ['--scope', 'scope'], ['-t', 'transport'], ['--transport', 'transport']])
// What the owner pasted: { kind: 'empty' | 'url' | 'command' | 'bad', url?, line?, name?, from?, problem? }.
// Also takes "claude mcp add NAME -- npx …" and "codex mcp add NAME -- …" lines, and line continuations.
// Env values, headers and other options are refused with what to remove, never dropped silently.
export function readPasted(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { kind: 'empty' }
  if (text.startsWith('{')) return fromJson(text)
  const one = text.replace(/\s*[\\^`]?\s*[\r\n]+\s*/g, ' ').trim()
  if (/^https?:\/\/\S+$/i.test(one)) return { kind: 'url', url: one }
  const t = tokens(one)
  if (/^(?:claude|codex|gemini)(?:\.exe|\.cmd)?$/i.test(t[0] ?? '') && t[1]?.toLowerCase() === 'mcp' && t[2]?.toLowerCase() === 'add') {
    const dash = t.indexOf('--')
    const head = dash < 0 ? t.slice(3) : t.slice(3, dash), positional = [], refused = []
    let transport = ''
    for (let i = 0; i < head.length; i++) {
      const a = head[i], eq = a.indexOf('='), flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a
      if (!a.startsWith('-')) { positional.push(a); continue }
      const value = flag !== a ? a.slice(eq + 1) : head[++i] ?? ''
      if (CLI_FLAGS.get(flag) === 'transport') transport = value.toLowerCase()
      else if (!CLI_FLAGS.has(flag)) refused.push(flag)
    }
    const name = positional[0] ?? ''
    if (refused.length) return { kind: 'bad', name, problem: T(`${[...new Set(refused)].join(', ')} 옵션은 가져올 수 없습니다. 이 옵션을 빼고 다시 붙여넣으세요. 환경 변수와 헤더의 비밀값은 일손에 넣지 않습니다.`,
      `The option${refused.length > 1 ? 's' : ''} ${[...new Set(refused)].join(', ')} cannot be imported. Remove ${refused.length > 1 ? 'them' : 'it'} and paste again. Secrets in env or headers are never put into Ilson.`) }
    if (transport && !['stdio', 'http'].includes(transport)) return { kind: 'bad', name, problem: T(`연결 방식 ‘${transport}’은 지원하지 않습니다. stdio 또는 Streamable HTTP 서버만 추가할 수 있습니다.`,
      `The transport “${transport}” is not supported. Only stdio or Streamable HTTP servers can be added.`) }
    if (dash >= 0 && t.length > dash + 1 && transport !== 'http') return { kind: 'command', line: commandLine(t.slice(dash + 1)), name, from: 'cli' }
    const address = positional.find(a => /^https?:\/\//i.test(a))
    if (dash < 0 && address && transport !== 'stdio') return { kind: 'url', url: address, name, from: 'cli' }
    return { kind: 'bad', name, problem: T('‘--’ 뒤의 실행 명령이나 https:// 주소를 찾지 못했습니다.', 'No launch command after “--” and no https:// URL was found.') }
  }
  if (/^https?:\/\//i.test(one)) return { kind: 'bad', problem: T('주소에 공백이 있습니다. 주소만 붙여넣으세요.', 'The URL contains spaces. Paste the URL only.') }
  return { kind: 'command', line: one }
}

// ---------- download risk ----------

const base = path => String(path ?? '').split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/, '')
// The package a runner downloads: the first argument that is not a flag, or the value of its package flag.
function packageAfter(args, packageFlags, valued = []) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const eq = a.indexOf('=')
    if (packageFlags.includes(eq > 0 ? a.slice(0, eq) : a)) return eq > 0 ? a.slice(eq + 1) : args[i + 1] ?? ''
    if (valued.includes(a)) { i++; continue }
    if (!a.startsWith('-')) return a
  }
  return ''
}
// { registry: 'npm' | 'PyPI' | 'JSR' | 'URL' | 'container', pkg } when running the command first downloads code; else null.
export function downloadRisk(line, source) {
  const t = tokens(line)
  const first = base(t[0]), rest = t.slice(1)
  const npm = args => ({ registry: 'npm', pkg: packageAfter(args, ['-p', '--package']) })
  if (['npx', 'bunx', 'pnpx'].includes(first)) return npm(rest)
  if (first === 'npm' && ['exec', 'x'].includes(rest[0])) return npm(rest.slice(1))
  if (['pnpm', 'yarn'].includes(first) && rest[0] === 'dlx') return npm(rest.slice(1))
  if (first === 'bun' && rest[0] === 'x') return npm(rest.slice(1))
  if (first === 'uvx') return { registry: 'PyPI', pkg: packageAfter(rest, ['--from'], ['--with', '--python', '-p', '--index-url']) }
  if (first === 'uv' && rest[0] === 'tool' && ['run', 'install'].includes(rest[1])) return { registry: 'PyPI', pkg: packageAfter(rest.slice(2), ['--from'], ['--with', '--python', '-p']) }
  if (first === 'uv' && rest[0] === 'run' && rest.some(a => a === '--with' || a.startsWith('--with='))) return { registry: 'PyPI', pkg: packageAfter(rest.slice(1), ['--with']) }
  if (first === 'pipx' && rest[0] === 'run') return { registry: 'PyPI', pkg: packageAfter(rest.slice(1), ['--spec']) }
  if (first === 'deno') {
    const remote = rest.find(a => /^(?:npm|jsr):|^https?:\/\//i.test(a))
    if (remote) return { registry: /^npm:/i.test(remote) ? 'npm' : /^jsr:/i.test(remote) ? 'JSR' : 'URL', pkg: remote }
  }
  if (['docker', 'podman'].includes(first) && rest[0] === 'run') return { registry: 'container', pkg: '' }
  // The host may resolve npx to node.exe with npx-cli.js: the resolved arguments still say so.
  const resolved = (source?.args ?? []).map(String)
  const cli = resolved.findIndex(a => /[\\/]np[mx]-cli\.js$/i.test(a))
  if (cli >= 0) return npm(/npm-cli\.js$/i.test(resolved[cli]) ? resolved.slice(cli + 2) : resolved.slice(cli + 1))
  if (base(source?.command) === 'uvx') return { registry: 'PyPI', pkg: packageAfter(resolved, ['--from']) }
  return null
}
// "@scope/pkg@1.2.3", "pkg==1.0" and container digests count as pinned; "pkg" and "pkg@latest" do not.
const pinned = (risk) => !!risk.pkg && (risk.registry === 'PyPI' ? /[=<>~]=|@\d/.test(risk.pkg) :
  /^(?:npm:|jsr:)?@?[^@]+@(?!latest$|next$)[\w.^~<>=-]+$/.test(risk.pkg))
export function riskText(risk) {
  if (!risk) return ''
  const what = risk.registry === 'container' ? T('컨테이너 이미지', 'a container image') : risk.registry === 'URL' ? T('인터넷 주소의 코드', 'code from a URL') :
    T(`${risk.registry} 패키지`, `the ${risk.registry} package`) + (risk.pkg ? ` ${risk.pkg}` : '')
  return T(`실행할 때 인터넷에서 ${what}를 받아 실행합니다.`, `Running it downloads and runs ${what} from the internet.`) +
    (pinned(risk) ? '' : T(' 버전을 고정하지 않아 실행할 때마다 다른 버전이 올 수 있습니다. 예) 이름@1.2.3', ' No version is pinned, so each run may get a different version. E.g. name@1.2.3'))
}
export const riskBadge = risk => risk ? T(`인터넷에서 받음 · ${risk.registry === 'container' ? '컨테이너' : risk.registry}`,
  `Downloads · ${risk.registry === 'container' ? 'container' : risk.registry}`) : ''

// ---------- host imports ----------

const unreadable = () => new OperatorError(T('응답 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.', 'The reply format is not recognized. Check the Ilson version.'), 'protocol')
// The host turns a failure while running into "operation_failed": say what the step needed instead.
async function imported(step, input, failed) {
  let value
  try { value = await call('imports', step, input) } catch (error) {
    throw error instanceof ApiError && error.kind === 'server' ? new OperatorError(failed()) : error
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unreadable()
  return value
}
const text = (value, max = 2048) => typeof value === 'string' && value.length > 0 && value.length <= max
const folderOk = value => text(value, 256) && isLocalPath(value)

// Skill folders found on this PC that hold at least one skill: [{ id, label, root, count }]. Existing directories
// only, and reading them lists nothing inside, so the wizard loads this as soon as it opens.
export async function skillFolders() {
  const value = await imported('skills', {}, () => T('이 PC의 스킬 폴더를 찾지 못했습니다. 폴더를 직접 고르세요.', 'Could not look for skill folders on this PC. Choose a folder instead.'))
  if (!Array.isArray(value.items)) throw unreadable()
  const out = [], roots = new Set()
  for (const row of value.items) {
    if (!row || !text(row.id, 256) || !folderOk(row.root) || roots.has(row.root.toLowerCase())) continue
    const n = Number.isInteger(row.count) && row.count >= 0 ? row.count : null
    if (n === 0) continue
    roots.add(row.root.toLowerCase())
    out.push({ id: row.id, label: text(row.label, 200) ? row.label : folderLabel(row.root) || row.id, root: row.root, count: n })
  }
  return out
}

const TRANSPORTS = new Set(['stdio', 'http', 'sandbox'])
// The agent environments MCP servers are imported from, in the order they are shown. Names are exact.
export const IMPORT_PROFILES = ['Codex', 'Claude Code', 'Antigravity', 'Pi']
const whole = value => Number.isInteger(value) && value >= 0 ? value : null
// Servers set up directly in the agent environments found on this PC. profiles: every environment whose settings were
// found, with { count, available }, also when it holds no server or none that can be imported. items: one row per
// server set up directly; gateway entries that forward other servers are not listed by the host.
// Malformed rows are dropped, not guessed at. issues: what the host could not read, in its words.
export async function mcpImports() {
  const value = await imported('mcp', {}, () => T('에이전트 환경의 MCP 설정을 읽지 못했습니다. ‘다시 확인’을 누르거나 새로 추가하세요.',
    'Could not read the MCP settings of the agent environments. Press “Check again”, or add the server yourself.'))
  if (!Array.isArray(value.items) || !Array.isArray(value.profiles)) throw unreadable()
  const found = new Map()
  for (const row of value.profiles) {
    if (!row || typeof row !== 'object' || !IMPORT_PROFILES.includes(row.profile) || found.has(row.profile)) continue
    const n = whole(row.count), available = whole(row.available)
    if (n === null || available === null || available > n) continue
    found.set(row.profile, { profile: row.profile, count: n, available })
  }
  const profiles = IMPORT_PROFILES.filter(name => found.has(name)).map(name => found.get(name))
  const items = [], refs = new Set()
  for (const row of value.items) {
    if (!row || typeof row !== 'object' || !found.has(row.profile) || !text(row.id, 256) || !text(row.ref) || refs.has(row.ref) ||
        !TRANSPORTS.has(row.transport) || typeof row.target !== 'string') continue
    refs.add(row.ref)
    items.push({ profile: row.profile, id: row.id, ref: row.ref, transport: row.transport, target: row.target,
      equivalent: /^[a-f0-9]{64}$/.test(row.equivalent) ? row.equivalent : null,
      label: text(row.label, 200) ? row.label : row.id, namespace: typeof row.namespace === 'string' ? row.namespace : '',
      blocked: text(row.blocked, 40) ? row.blocked : null, oauth: text(row.oauth, 40) ? row.oauth : null })
  }
  const issues = Array.isArray(value.issues) ? value.issues.filter(i => text(i, 500)).slice(0, 20) : []
  return { profiles, items, issues }
}

// The program a pasted command really runs on this PC. The host only resolves it: nothing is run or downloaded.
// Resolves to { status: 'ok', item: { label, namespace, target }, source: { command, args, cwd } } or { status }.
// isolatedHome is not passed on: the wizard always adds it itself and refuses a source that names it.
const RESOLVE = new Set(['invalid', 'unavailable', 'unsupported'])
export async function resolveCommand(line) {
  const value = await imported('command', { command: line }, () => T('명령을 확인하지 못했습니다. 다시 시도하거나 고급 설정에서 직접 입력하세요.',
    'The command could not be checked. Try again, or enter it under Advanced settings.'))
  if (value.status !== 'ok') {
    if (RESOLVE.has(value.status)) return { status: value.status }
    if (value.status === 'uninitialized') expectOk('wizard', value)
    throw unreadable()
  }
  const { item, source } = value
  if (!item || !source || (item.target !== undefined && !text(item.target, 4096)) || !folderOk(source.command) || !folderOk(source.cwd) || !Array.isArray(source.args) || source.args.length > 64 ||
      source.args.some(a => typeof a !== 'string' || a.length > 4096)) throw unreadable()
  return { status: 'ok',
    item: { label: text(item.label, 200) ? item.label : '', namespace: typeof item.namespace === 'string' ? item.namespace : '',
      target: typeof item.target === 'string' ? item.target : '' },
    source: { command: source.command, args: [...source.args], cwd: source.cwd } }
}
export const resolveText = status => ({
  invalid: T('명령을 읽을 수 없습니다. 따옴표 짝을 확인하고 실행 명령 한 줄만 넣으세요.', 'The command cannot be read. Check the quotes and enter the one-line launch command only.'),
  unavailable: T('이 PC에서 실행 파일을 찾지 못했습니다. Node.js, uv 등이 설치되어 있는지 확인하거나 전체 경로를 쓰세요.',
    'The program was not found on this PC. Check that Node.js, uv or the like is installed, or use the full path.'),
  unsupported: T('이 명령 형식은 지원하지 않습니다. 고급 설정에서 실행 파일과 인자를 직접 입력하세요.',
    'This kind of command is not supported. Enter the program and arguments under Advanced settings.'),
})[status] ?? errorText(null)

// ---------- wording ----------

export const transportText = code => ({ stdio: T('로컬 실행', 'Local program'), http: 'HTTP', sandbox: 'AppSandbox' })[code] ?? code
export const blockedText = code => ({
  disabled: T('원래 환경에서 꺼져 있음', 'Turned off where it is set up'),
  unsupported: T('일손이 지원하지 않는 방식', 'Not supported by Ilson'),
  unavailable: T('실행 파일이나 폴더가 없음', 'Program or folder missing'),
  credentials: T('저장된 키나 로그인을 써서 가져올 수 없음 · 새로 추가하세요', 'Uses saved keys or sign-ins · add it yourself instead'),
  command: T('실행 명령을 가져올 수 없음 · 명령을 붙여넣어 추가하세요', 'Its command cannot be imported · paste the command instead'),
})[code] ?? T('지금 사용할 수 없음', 'Not available now')

const mono = value => h('span', { class: 'mono' }, value)
const lines = parts => parts.filter(Boolean)
const runRights = () => T('현재 Windows 사용자 권한으로 실행되어 파일 변경과 외부 통신이 가능합니다. 도구 목록만 받고 도구는 호출하지 않습니다. 신뢰하는 서버일 때만 실행하세요.',
  'It runs with your Windows user rights and can change files and talk to outside services. Only the tool list is requested; no tool is called. Run it only if you trust it.')
// The user folder a local server sees: one of Ilson's, or the owner's own. One name on every screen.
export const homeName = own => own ? T('내 사용자 폴더', 'My user folder') : T('일손 전용 폴더', "Ilson's own folder")
export const homeLabel = () => T('사용자 폴더', 'User folder')
const homeText = () => homeName(false) + T(' · 운영체제 격리는 아님', ' · not operating-system isolation')

export { runRights }

// Run confirmation for a pasted command: the resolved program, arguments and folder, and any download, before it runs.
export function commandConfirm(resolved, risk) {
  const { item, source } = resolved
  return { title: T('이 명령을 실행할까요?', 'Run this command?'), verb: T('실행하고 도구 목록 받기', 'Run and list tools'), danger: true,
    body: lines([
      facts([[T('서버', 'Server'), item.label || null], [T('확인한 대상', 'Resolved target'), item.target ? mono(item.target) : null],
        [T('실행 파일', 'Program'), mono(source.command)],
        [T('인자', 'Arguments'), source.args.length ? mono(commandLine(source.args)) : T('없음', 'none')],
        [T('작업 폴더', 'Folder'), mono(source.cwd)], [homeLabel(), homeText()]]),
      risk ? noteBox(riskText(risk), 'warn') : null,
      runRights()]) }
}
// Connect confirmation for a typed or pasted URL, or the local AppSandbox. auth: 'none' | 'oauth' | 'key'.
export function connectConfirm(http, auth) {
  if (http.appSandbox) return { title: T('AppSandbox에 연결할까요?', 'Connect to AppSandbox?'), verb: T('연결하고 도구 목록 받기', 'Connect and list tools'),
    body: [facts([[T('대상', 'Target'), mono('AppSandbox (127.0.0.1)')], [T('인증', 'Sign-in'), T('AppSandbox의 로컬 연결 정보', 'AppSandbox\'s local connection details')]]),
      T('이 PC에서 실행 중인 AppSandbox에 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다.', 'Connects to the AppSandbox running on this PC and asks only for its tool list. No tool is called.')] }
  const how = auth === 'oauth' ? T(`OAuth · 일손 계정 별칭 ${http.auth.oauth}`, `OAuth · Ilson account alias ${http.auth.oauth}`) :
    auth === 'key' ? T(`API 키 · 환경 변수 ${http.auth.apiKeyEnv}`, `API key · variable ${http.auth.apiKeyEnv}`) : T('없음', 'None')
  return { title: T('이 서버에 연결할까요?', 'Connect to this server?'), verb: T('연결하고 도구 목록 받기', 'Connect and list tools'),
    body: [facts([[T('주소', 'URL'), mono(http.url)], [T('인증', 'Sign-in'), how]]),
      T('이 주소에 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다. 신뢰하는 주소인지 확인하세요.', 'Connects to this URL and asks only for its tool list. No tool is called. Check that you trust this address.')] }
}
// What the owner confirms before an imported server is run or contacted: where it came from, its ID and target.
export function importConfirm(item) {
  const [command, folder] = item.target.split('\n')
  const where = [[T('가져온 곳', 'From'), item.profile], ['ID', mono(item.id)]]
  if (item.transport === 'stdio') {
    const risk = downloadRisk(command ?? '')
    return { title: T('이 서버를 실행할까요?', 'Run this server?'), verb: T('실행하고 도구 목록 받기', 'Run and list tools'), danger: true,
      body: lines([facts([...where, [T('명령', 'Command'), mono(command || '—')], [T('작업 폴더', 'Folder'), folder ? mono(folder) : null], [homeLabel(), homeText()]]),
        risk ? noteBox(riskText(risk), 'warn') : null, runRights()]) }
  }
  if (item.transport === 'sandbox') return { title: T('AppSandbox에 연결할까요?', 'Connect to AppSandbox?'), verb: T('연결하고 도구 목록 받기', 'Connect and list tools'),
    body: [facts([...where, [T('대상', 'Target'), mono(item.target || 'AppSandbox (127.0.0.1)')]]),
      T('이 PC에서 실행 중인 AppSandbox에 로컬 연결 정보로 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다.',
        'Connects to the AppSandbox running on this PC with its local connection details and asks only for its tool list. No tool is called.')] }
  return { title: T('이 서버에 연결할까요?', 'Connect to this server?'), verb: T('연결하고 도구 목록 받기', 'Connect and list tools'),
    body: [facts([...where, [T('주소', 'URL'), mono(item.target)], [T('인증', 'Sign-in'), item.oauth ? T(`OAuth · 일손 계정 별칭 ${item.oauth}`, `OAuth · Ilson account alias ${item.oauth}`) : null]]),
      T('이 주소에 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다. 신뢰하는 주소인지 확인하세요.', 'Connects to this URL and asks only for its tool list. No tool is called. Check that you trust this address.')] }
}

// What the owner confirms before a server set up on this PC (Ilson's own MCP settings) is run or contacted.
// local: { name, transport: 'stdio' | 'http', target }. The pinned settings are used as they are; nothing is rewritten.
// Anything but 'http' is treated as a program that runs.
export function localConfirm(local) {
  const target = String(local.target ?? '')
  const where = [[T('서버', 'Server'), local.name]]
  if (local.transport !== 'http') {
    const risk = downloadRisk(target.split('\n')[0] ?? '')
    return { title: T('이 서버를 실행할까요?', 'Run this server?'), verb: T('실행하고 도구 목록 받기', 'Run and list tools'), danger: true,
      body: lines([facts([...where, [T('방식', 'Type'), transportText('stdio')], [T('실행 대상', 'Runs'), h('span', { class: 'mono pre-line' }, target || '—')]]),
        risk ? noteBox(riskText(risk), 'warn') : null,
        noteBox(runRights(), 'danger')]) }
  }
  return { title: T('이 서버에 연결할까요?', 'Connect to this server?'), verb: T('연결하고 도구 목록 받기', 'Connect and list tools'),
    body: [facts([...where, [T('주소', 'URL'), mono(target || '—')]]),
      T('이 PC의 설정 그대로 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다. 신뢰하는 주소인지 확인하세요.',
        'Connects with this PC\'s settings as they are and asks only for the tool list. No tool is called. Check that you trust this address.')] }
}

// Case-insensitive match of every word in the query against any of the given texts.
export function matches(query, ...texts) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const hay = texts.filter(t => typeof t === 'string').join('\n').toLowerCase()
  return words.every(word => hay.includes(word))
}

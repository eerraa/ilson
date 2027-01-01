// Tailscale Funnel for the manager: reads the state, and publishes or withdraws one entry on port 443 when the owner asks.
// Tailscale keeps one configuration for every program on this PC, and Funnel makes a whole port public. So Ilson touches
// port 443 only while it is empty or holds nothing but its own entry, reads it again right before each write, and looks
// at the result afterwards. It never resets, disconnects or signs out Tailscale, and it uses no other port.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, win32 } from 'node:path'
import { z } from 'zod'
import { withManagement } from './management-state.ts'
import { config, routerStatus } from './state.ts'

type Result = { code: number | null, out: string, found?: string, denied?: boolean }
// Fixed arguments without a shell. A command that hangs is ended; until ends one that waits for the owner in a browser.
function run([file, ...before]: string[], args: string[], wait: number, until?: RegExp) {
  return new Promise<Result>(done => {
    const child = spawn(file!, [...before, ...args], { shell:false, windowsHide:true, stdio:['ignore', 'pipe', 'pipe'] })
    let out = '', seen = ''
    const end = (code: number | null, found?: string) => { clearTimeout(timer); child.kill(); done({ code, out, found, denied:/access denied|permission denied/i.test(seen) }) }
    const timer = setTimeout(end, wait, null)
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => {
      if (stream === child.stdout) out += text
      seen = (seen + text).slice(-8192)
      const [found] = until?.exec(seen) ?? []
      if (found || out.length > 4_000_000) end(null, found)
    })
    child.once('error', () => end(null)).once('close', code => end(code))
  })
}

// Only the program Tailscale's installer put there, never one found through PATH or the current folder. A test brings a stand-in.
export async function findTailscale() {
  if (process.env.NODE_TEST_CONTEXT) return
  const usual = join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale\\tailscale.exe')
  if (existsSync(usual)) return [usual]
  const { out } = await run([join(process.env.SystemRoot!, 'System32/reg.exe')], ['query', 'HKLM\\SOFTWARE\\Tailscale IPN', '/ve', '/reg:64'], 5000)
  const folder = /REG_SZ\s+([A-Za-z]:\\[^\r\n"]+)/.exec(out)?.[1]?.trim()
  const program = folder && win32.join(folder, 'tailscale.exe')
  return program && existsSync(program) ? [program] : undefined
}

// Only what is read here; anything else Tailscale adds is ignored.
const statusShape = z.looseObject({
  Version:z.string(), BackendState:z.string(),
  Self:z.looseObject({ DNSName:z.string(), KeyExpiry:z.string().optional(), CapMap:z.record(z.string(), z.unknown()).nullish(),
    Capabilities:z.array(z.string()).nullish() }).nullish(),
  CurrentTailnet:z.looseObject({ MagicDNSEnabled:z.boolean().optional() }).nullish(),
})
const ports = {
  TCP:z.record(z.string(), z.unknown()).nullish(), Web:z.record(z.string(), z.unknown()).nullish(),
  AllowFunnel:z.record(z.string(), z.boolean()).nullish(),
}
const serveShape = z.looseObject({ ...ports, Foreground:z.record(z.string(), z.looseObject(ports)).nullish() })

const target = (port: number) => 'http://127.0.0.1:' + port
const at443 = (values: object | null | undefined) => Object.entries(values ?? {}).filter(([name]) => name === '443' || name.endsWith(':443'))

// What port 443 holds. own: the targets that are Ilson's. An entry counts as Ilson's only if it is exactly what publish()
// writes, public and alone; one more path, another option or a private page makes the port somebody else's.
function port443(serve: z.output<typeof serveShape>, name: string, own: string[]) {
  const tcp = at443(serve.TCP), web = at443(serve.Web), open = new Map(at443(serve.AllowFunnel))
  const other = Object.values(serve.Foreground ?? {}).some(v => at443(v.TCP).length || at443(v.Web).length)
  if (!tcp.length && !web.length && !other) return { use:'free' as const }
  const targets = web.map(([, value]) => own.find(to => JSON.stringify(value) === JSON.stringify({ Handlers:{ '/':{ Proxy:to } } })))
  if (!other && web.length && JSON.stringify(tcp) === '[["443",{"HTTPS":true}]]' && targets.every((to, i) => to && open.get(web[i]![0]) === true))
    return { use:'own' as const, to:targets[web.findIndex(([key]) => key === name + ':443')] }
  const shown = web.flatMap(([, value]) => Object.values((value as { Handlers?: object } | null)?.Handlers ?? {}).map(h => String(h?.Proxy ?? '')))
  return { use:'taken' as const, open:[...open.values()].some(Boolean), by:shown.filter(to => /^[\w:/.[\]+-]{1,80}$/.test(to)).slice(0, 3) }
}

// The Funnel entry may still lead to the port Ilson had before it was changed; connection-management.ts notes that one.
export const formerPort = 'former_port'
function own() {
  const { port } = config(undefined, false)
  return withManagement(false, 'unavailable', db => {
    const former = db.prepare('SELECT value FROM numbers WHERE name=?').get(formerPort)?.value
    return { port, live:!!routerStatus(db, Date.now())?.live, targets:[port, ...(former ? [Number(former)] : [])].map(target) }
  })
}
const forgetFormer = () => withManagement(true, 'unavailable', db => { db.prepare('DELETE FROM numbers WHERE name=?').run(formerPort) })

// The rules of a tailnet can name the ports Funnel may use, as numbers and ranges. Read as Stim does (appandflow/stim).
const portRule = 'https://tailscale.com/cap/funnel-ports?ports='
function allowed(rights: Set<string>) {
  const rules = [...rights].filter(right => right.startsWith(portRule))
  return !rules.length || rules.some(rule => rule.slice(portRule.length).split(',').some(part => {
    const [first, last = first] = part.split('-').map(Number)
    return first! <= 443 && last! >= 443
  }))
}

const isFree = (port: number) => new Promise<boolean>(done => {
  const server = createServer().once('error', () => done(false)).listen(port, '127.0.0.1', () => server.close(() => done(true)))
})

const approval = /https:\/\/login\.tailscale\.com\/[\w/.?=&%-]+(?=\s)/
const request = z.strictObject({ address:z.string(), target:z.string() })

export function tailscale(find: () => Promise<string[] | undefined> = findTailscale, limits = { read:10_000, write:25_000 }) {
  // step: the one thing that is missing, or publish, renew and public.
  async function look() {
    const mine = own(), base = { target:mine.targets[0]! }
    const program = await find()
    if (!program) return { ...base, step:'install' }
    const read = async <T>(shape: z.ZodType<T>, ...args: string[]) => {
      const { out } = await run(program, args, limits.read)
      if (!out.trim()) return
      try { return shape.parse(JSON.parse(out)) } catch { return null }
    }
    const status = await read(statusShape, 'status', '--json')
    if (!status) return { ...base, step:status === null ? 'unreadable' : 'service' }
    const [, major, minor] = /^(\d+)\.(\d+)/.exec(status.Version) ?? []
    const version = major ? major + '.' + minor : ''
    // The command line that is used here came with 1.52.
    if (Number(major) < 1 || Number(major) === 1 && Number(minor) < 52) return { ...base, version, step:'update' }
    const waiting = { NeedsLogin:'signin', NeedsMachineAuth:'machine', Stopped:'off', Starting:'starting', NoState:'starting' }[status.BackendState]
    if (waiting) return { ...base, version, step:waiting }
    const name = status.Self?.DNSName.replace(/\.$/, '').toLowerCase() ?? ''
    if (status.BackendState !== 'Running' || !version) return { ...base, version, step:'unreadable' }
    if (status.CurrentTailnet?.MagicDNSEnabled === false || !name) return { ...base, version, step:'dns' }
    if (!/^[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net$/.test(name)) return { ...base, version, step:'unreadable' }
    const rights = new Set([...Object.keys(status.Self?.CapMap ?? {}), ...status.Self?.Capabilities ?? []])
    const expires = Date.parse(status.Self?.KeyExpiry ?? '')
    const more = { ...base, version, address:'https://' + name, approved:rights.has('https') && rights.has('funnel'),
      expires:expires > 0 ? expires : null }
    // Read last, so that as little as possible lies between this and a write.
    const serve = await read(serveShape, 'serve', 'status', '--json')
    if (!serve) return { ...more, step:'unreadable' }
    const port = port443(serve, name, mine.targets)
    if (port.use === 'taken') return { ...more, step:'taken', open:port.open, by:port.by }
    const step = port.use === 'free' || !port.to ? 'publish' : port.to === base.target ? 'public' : 'renew'
    return { ...more, own:port.use === 'own', step:step !== 'public' && more.approved && !allowed(rights) ? 'rule' : step }
  }
  type Look = Awaited<ReturnType<typeof look>>
  const command = async (...args: string[]) => run((await find())!, ['funnel', ...args], limits.write, approval)
  const withdraw = () => command('--https=443', 'off')
  const answer = (status: string, state: Look, link?: string) => ({ status, state, link })

  // address and target are what the owner was shown. Anything else by now, and nothing is written.
  async function publish(shown: z.output<typeof request>) {
    const { live, port } = own()
    // Whatever listens on this port becomes public, so it has to be Ilson or nobody.
    if (!live && !await isFree(port)) return answer('occupied', await look())
    const agreed = (state: Look, ...steps: string[]) => 'address' in state && state.address === shown.address && state.target === shown.target && steps.includes(state.step)
    let state = await look()
    if (agreed(state, 'renew')) {
      await withdraw()
      state = await look()
    }
    if (!agreed(state, 'publish')) return answer(state.step === 'public' ? 'ok' : 'changed', state)
    const { found, denied } = await command('--bg', '--https=443', shown.target)
    const after = await look()
    if (after.step === 'public') {
      forgetFormer()
      return answer('ok', after)
    }
    // Somebody else came in between, and what they put there is public now too.
    if (after.step === 'taken') return answer('mixed', after)
    return found ? answer('approval', after, found) : answer(denied ? 'denied' : 'failed', after)
  }
  async function stop() {
    const state = await look()
    if (!('own' in state) || !state.own) return answer('changed', state)
    await withdraw()
    const after = await look()
    if ('own' in after && after.own && after.step !== 'publish') return answer('failed', after)
    if (after.step === 'publish') forgetFormer()
    return answer(after.step === 'publish' ? 'ok' : 'changed', after)
  }
  return async (step: string, input: unknown) => {
    if (step === 'inspect') return look()
    if (step === 'publish') return publish(request.parse(input))
    if (step === 'stop') return stop()
    throw new Error()
  }
}

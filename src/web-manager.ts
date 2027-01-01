// Local owner session only. No management endpoint is registered on the MCP listener.
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { accessRequest, browserAccess, browserDays } from './browser-access.ts'
import { connectName, findMadang, openMadang, recordApp } from './app-link.ts'
import { ownerOAuth, type Consent } from './owner-oauth.ts'
import { pickPath } from './owner-picker.ts'
import { activity } from './activity.ts'
import { manage } from './catalog-management.ts'
import { catalogLibrary } from './catalog-library.ts'
import { localResources } from './local-resources.ts'
import { ownerImports } from './owner-imports.ts'
import { cli } from './cli.ts'
import { listDetails, manageConnection, reservedPort } from './connection-management.ts'
import { manageSync, syncExceptions } from './sync-management.ts'
import { manageGrant } from './grant-management.ts'
import { manageHarnessGuide } from './harness-guide.ts'
import { clientView } from './client-view.ts'
import { waitingForOwner } from './policy-management.ts'
import { replaceHomeFile } from './home.ts'
import { managerName, mark, running } from './marks.ts'
import { config, homePath } from './state.ts'
import { StartupError } from './core/owner-error.ts'
import { CallError } from './worker/call-error.ts'
import { requestStop, taskSnapshot } from './task-monitor.ts'
import { tailscale } from './tailscale.ts'

const types = new Map([['html','text/html'], ['js','text/javascript'], ['css','text/css'], ['svg','image/svg+xml']])
function assets() {
  const dir = resolve(import.meta.dirname, '../manager/web')
  const files = new Map<string, { type: string, bytes: Buffer }>()
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const type = types.get(file.name.split('.').at(-1)!)
    if (!type || !file.isFile() || !/^[a-z0-9._-]+$/i.test(file.name)) continue
    files.set(file.name === 'index.html' ? '/' : '/' + file.name, { type, bytes: readFileSync(join(dir, file.name)) })
  }
  if (!files.has('/')) throw new Error('Web manager is not installed')
  return files
}

const request = z.strictObject({
  op: z.string(), step: z.string().optional(), input: z.record(z.string(), z.unknown()).optional(),
})
const toggle = z.strictObject({ enabled: z.boolean() })
const json = async (...args: string[]) => JSON.parse(await cli([...args, '--json']))
const steps = ['inspect', 'preview', 'apply']

// Reuse the owner's revision-bound preview/apply paths. Never accept CLI arguments,
// executable names for the manager, home directories or environment from the page.
function actions(oauth: ReturnType<typeof ownerOAuth>, lifetime: AbortSignal, find: () => Promise<string | undefined>, funnel: ReturnType<typeof tailscale>) {
  const library = catalogLibrary()
  const local = localResources()
  let observed: string | undefined
  return async ({ op, step, input }: z.output<typeof request>) => {
    if (step !== undefined) {
      if (op === 'local' || op === 'skills' || op === 'mcp') return local.handle(op,step,input)
      if (op === 'pick') return pickPath(step, lifetime)
      if (op === 'imports') return ownerImports(step,input)
      // The other product's window: whether it is on this PC, and opening it for the same new connection.
      if (op === 'madang') {
        if (step === 'inspect') return { found:!!await find() }
        if (step === 'open') return { opened:await openMadang(z.string().optional().parse(input?.name), find) }
      }
      if (op === 'tailscale') return funnel(step, input)
      if (op === 'oauth') return oauth.handle(step, input)
      if (op === 'connection' && steps.includes(step)) {
        // Delete is the page's only way to remove a connection. The CLI keeps revoke.
        if (input?.action === 'revoke') return { status:'invalid' }
        if (input?.action === 'sync') return manageSync(step,input)
        if (input?.action === 'exceptions') return syncExceptions(step,input)
        if (input?.action === 'sent') return clientView(step,input)
        if (input?.action === 'waiting') return waitingForOwner(step,input)
        return manageConnection(step, input)
      }
      if (op === 'grant' && steps.includes(step)) return manageGrant(step, input)
      if (op === 'harnessGuide') return manageHarnessGuide(step, input)
      if (op === 'catalog' && (step === 'preview' || step === 'apply')) return manage(step, input)
      if (op === 'wizard' && ['check', 'discover', 'review', 'skills-list', 'skills-review', 'skills-check'].includes(step))
        return library.review(step, input)
      if (op === 'library') return library.handle(step, input)
      if (op === 'activity') {
        if (step === 'inspect') return { ...activity(homePath(), true), ...taskSnapshot() }
        if (step === 'stop') return { accepted: requestStop(z.string().min(1).max(256).parse(input?.key)) }
      }
      throw new Error()
    }
    switch (op) {
      case 'status': {
        const status = await json('status', '--manager')
        if (status.router.live) observed = (await json('observe')).run
        return status
      }
      case 'inventory': {
        const rows = await json('inventory')
        const known = listDetails()
        return Array.isArray(rows) ? rows.map(row => ({ ...row, ...known.get(row.key) })) : rows
      }
      case 'logon': return json('logon', 'status')
      case 'config': {
        const { publicUrl, port } = config(undefined, false)
        return { publicUrl, port, dataDir:homePath(),
          portable:existsSync(resolve(import.meta.dirname, '../PORTABLE.txt')) }
      }
      case 'up': case 'shutdown': case 'stop': case 'resume': return cli([op])
      case 'recover': {
        if (!observed) throw new Error()
        return cli(['recover', observed])
      }
      case 'setLogon': case 'setHarness':
        return json(op === 'setLogon' ? 'logon' : 'harness', toggle.parse(input).enabled ? 'on' : 'off')
      default: throw new Error()
    }
  }
}

async function openBrowser(link: URL) {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('Tests require a private browser')
  await promisify(execFile)(join(process.env.SystemRoot!, 'System32/rundll32.exe'),
    ['url.dll,FileProtocolHandler', link.href], { windowsHide:true })
}

// The manager tries the same local port on each launch, as Madang's settings host does,
// so the page keeps one origin. A busy or blocked port falls back to an ephemeral one.
export const managerPort = reservedPort

// Leave the router's configured port free even while the router is stopped. An unreadable
// configuration must not keep the manager from opening, because the owner may fix it there.
export function preferredPort(port = managerPort) {
  try { return config(undefined, false).port === port ? 0 : port } catch { return 0 }
}

export async function listenLocal(server: Server, port: number) {
  const attempt = (value: number) => new Promise<void>((ready, reject) => {
    const failed = (error: Error) => { server.off('listening', listening); reject(error) }
    const listening = () => { server.off('error', failed); ready() }
    server.once('error', failed).once('listening', listening)
    server.listen(value, '127.0.0.1')
  })
  try { await attempt(port) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (port === 0 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error
    await attempt(0)
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing listener')
  return address.port
}

// The page stays open to a bookmark while the server of this data folder runs.
function serverRuns() {
  try { return running(homePath()) } catch { return false }
}

// One manager for each data folder: a later Ilson.exe asks the one that runs to open its page once more. The key in this file
// does only that, in the owner's browser, and gives its caller nothing. No data folder is made for it.
const instanceFile = () => join(homePath(), 'manager.json')
export async function openRunning(connect?: string | true) {
  try {
    const { origin, key } = JSON.parse(readFileSync(instanceFile(), 'utf8'))
    if (!/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(origin)) return false
    const reply = await fetch(origin + '/open', { method:'POST', redirect:'error', signal:AbortSignal.timeout(3000),
      headers:{ Authorization:'Bearer ' + key }, body:connect === undefined ? '' : connect === true ? '.' : connect })
    return reply.ok
  } catch { return false }
}

// undefined: another manager of this data folder runs, starts or is on its way out. null: there is no data folder yet.
async function claimManager() {
  if (!existsSync(homePath())) return null
  try { return await mark(managerName(homePath())) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return
    throw error
  }
}

// owner: the mark of the one manager of its data folder. serve: started with the server, for no page yet.
export async function startWebManager(idleMs = 30 * 60_000, consent: Consent = { open:openBrowser },
                                      { port = managerPort, connect, single = false, owner = null, serve = false, serves = serverRuns, watchMs = 2000,
                                        find = () => findMadang(), funnel = tailscale() }:
                                      { port?: number, connect?: string | true, single?: boolean, owner?: import('node:net').Server | null, serve?: boolean, serves?: () => boolean, watchMs?: number,
                                        find?: () => Promise<string | undefined>, funnel?: ReturnType<typeof tailscale> } = {}) {
  const files = assets()
  const access = browserAccess(() => join(homePath(), 'browsers.json'))
  const oauth = ownerOAuth(consent)
  const lifetimeController = new AbortController()
  const dispatch = actions(oauth, lifetimeController.signal, find, funnel)
  const instance = randomBytes(32).toString('base64url')
  let host = '', closing = false, busy = false, picking = false, recorded = !single, used = serve ? -Infinity : Date.now(), served = serve
  const closed = Promise.withResolvers<void>()
  function close() {
    if (closing) return
    closing = true
    lifetimeController.abort()
    oauth.cancel()
    clearInterval(watch)
    owner?.close()
    try { if (single && JSON.parse(readFileSync(instanceFile(), 'utf8')).key === instance) rmSync(instanceFile()) } catch { /* None, or another one's. */ }
    server.close(() => closed.resolve())
  }
  function record() {
    if (recorded || !existsSync(homePath())) return
    recorded = true
    // The data folder was made after the start.
    if (!owner) mark(managerName(homePath())).then(server => { if (closing) server.close(); else owner = server }, () => {})
    try { access.save() } catch { /* This browser is remembered until this manager ends. */ }
    const temporary = instanceFile() + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temporary, JSON.stringify({ origin:'http://' + host, key:instance }) + '\n', { flag:'wx', mode:0o600 })
      replaceHomeFile(temporary, instanceFile())
    } catch { /* The next Ilson.exe then starts a manager of its own. */ } finally { rmSync(temporary, { force:true }) }
  }
  // Opened with --connect: the page starts with the window for a new connection, under this name if it is free.
  const link = (connect?: string | true) => 'http://' + host + '/#' + access.ticket() + (connect === undefined ? '' : '.connect' + (connect === true ? '' : '.' + connect))
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    const fail = (code: number, error: string, message?: string) =>
      res.writeHead(code, { 'Content-Type':'application/json', Connection:'close' }).end(JSON.stringify({ ok:false, error, message }))
    const h = req.headers
    if (h.host !== host || (h.origin && h.origin !== 'http://' + host)) return fail(403, 'forbidden')
    // Not a refusal: a page must not take a manager on its way out for one that forgot its browser.
    if (closing) return fail(503, 'closing')
    if (req.method === 'GET') {
      const file = files.get(req.url!)
      if (!file) return fail(404, 'not_found')
      return res.writeHead(200, { 'Content-Type':file.type + '; charset=utf-8' }).end(file.bytes)
    }
    // From another Ilson.exe, never from a page: a browser names its origin on every POST.
    if (req.method === 'POST' && req.url === '/open' && !h.origin && !h['sec-fetch-site'] && h.authorization === 'Bearer ' + instance) {
      let name = ''
      for await (const chunk of req) if ((name += chunk).length > 40) return fail(413, 'too_large')
      used = Date.now()
      try { await consent.open(new URL(link(!name ? undefined : connectName.test(name) ? name : true))) } catch { return fail(400, 'operation_failed') }
      return res.writeHead(200).end()
    }
    const entering = req.url === '/access'
    const session = h.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1]
    // Never through a proxy or a tunnel, whatever Host it sends.
    if (req.method !== 'POST' || (!entering && req.url !== '/api') || h.origin !== 'http://' + host ||
        (entering ? h['sec-fetch-site'] !== 'same-origin' : !access.valid(session) || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin')) ||
        Object.keys(h).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'cf-connecting-ip'))
      return fail(403, 'forbidden')
    if (h['content-type']?.split(';')[0]?.trim() !== 'application/json') return fail(415, 'json_required')
    const max = entering ? 1024 : 16 * 1024 * 1024
    if (Number(h['content-length']) > max) return fail(413, 'too_large')
    let body
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > max) return fail(413, 'too_large')
        chunks.push(chunk)
      }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (entering) {
        const answer = await access.answer(accessRequest.parse(value))
        if (!answer) return fail(403, 'forbidden')
        used = Date.now()
        return res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({ ok:true, value:answer }))
      }
      body = request.parse(value)
    } catch { return fail(400, 'invalid_request') }
    if (closing) return fail(503, 'closing')
    if (!access.valid(session)) return fail(403, 'forbidden')
    // A native dialog can stay open behind the browser. It must never
    // block manual entry, catalog review, shutdown or session cancellation.
    const picker = body.op === 'pick'
    const passive = (body.op === 'local' && body.step === 'info') ||
      (body.op === 'skills' && (body.step === 'list' || body.step === 'origins' || body.step === 'compare')) ||
      (body.op === 'mcp' && (body.step === 'list' || body.step === 'get')) ||
      body.op === 'imports' || (body.op === 'library' && body.step === 'list')
    const exclusive = !picker && !passive && (body.step ? body.step !== 'inspect' :
      !['status', 'inventory', 'logon', 'config'].includes(body.op))
    if ((picker && picking) || (exclusive && busy)) return fail(409, 'busy')
    if (picker) picking = true
    if (exclusive) busy = true
    used = Date.now()
    record()
    try {
      if (body.op === 'browsers' && body.step === 'forget') access.forget(session!)
      const value = body.op === 'close' ? true : body.op === 'browsers' ? { count:access.count(), days:browserDays } : await dispatch(body)
      const result = JSON.stringify({ ok:true, value })
      res.writeHead(200, { 'Content-Type':'application/json' }).end(result)
      if (body.op === 'close') close()
    } catch (error) {
      // Do not send arbitrary exceptions, paths, configuration text or the operator's input.
      if (error instanceof StartupError) fail(400, error.code, error.message)
      else fail(400, error instanceof CallError && error.wall || 'operation_failed')
    } finally {
      if (picker) picking = false
      if (exclusive) busy = false
    }
  })
  host = '127.0.0.1:' + await listenLocal(server, preferredPort(port))
  access.bind('http://' + host)
  // While the server runs, a bookmark must find this page. After it stopped, the page can start it again, so a manager in use
  // stays; one that nobody used lately ends at once and frees the program's files.
  const watch = setInterval(() => {
    const unused = Date.now() - used
    if (serves()) served = true
    else if (unused >= idleMs || (served && unused >= Math.min(idleMs, 120_000))) close()
    else served = false
  }, Math.min(watchMs, idleMs))
  record()
  return { url:link(connect), close, closed:closed.promise }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--check') {
    assets()
  } else if (args.length === 1 && args[0] === '--serve') {
    // Set only by the test of the supervisor, which must leave the owner's port alone.
    const port = process.env.ILSON_TEST_MANAGER_PORT
    const owner = await claimManager()
    if (owner) await startWebManager(undefined, undefined, { single:true, owner, serve:true, ...(port && { port:Number(port) }) })
  } else if ((!args.length || args[0] === '--connect' && args.length <= 2) && process.platform === 'win32') {
    recordApp()
    const connect = !args.length ? undefined : connectName.test(args[1] ?? '') ? args[1] : true
    for (let attempt = 0; !await openRunning(connect); attempt++) {
      const owner = await claimManager()
      if (owner === undefined) {
        if (attempt === 25) { process.exitCode = 1; break }
        await delay(200)
        continue
      }
      const session = await startWebManager(undefined, undefined, { connect, single:true, owner })
      try {
        await openBrowser(new URL(session.url))
      } catch { session.close(); process.exitCode = 1 }
      break
    }
  } else process.exitCode = 1
}

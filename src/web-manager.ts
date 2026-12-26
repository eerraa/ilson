// Local owner session only. No management endpoint is registered on the MCP listener.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { ownerOAuth, type Consent } from './owner-oauth.ts'
import { pickPath } from './owner-picker.ts'
import { activity } from './activity.ts'
import { manage } from './catalog-management.ts'
import { catalogLibrary } from './catalog-library.ts'
import { localResources } from './local-resources.ts'
import { ownerImports } from './owner-imports.ts'
import { cli } from './cli.ts'
import { manageConnection, reservedPort } from './connection-management.ts'
import { manageSync } from './sync-management.ts'
import { manageGrant } from './grant-management.ts'
import { manageHarnessGuide } from './harness-guide.ts'
import { clientView } from './client-view.ts'
import { waitingForOwner } from './policy-management.ts'
import { config, homePath } from './state.ts'
import { StartupError } from './core/owner-error.ts'
import { requestStop, taskSnapshot } from './task-monitor.ts'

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
function actions(oauth: ReturnType<typeof ownerOAuth>, lifetime: AbortSignal) {
  const library = catalogLibrary()
  const local = localResources()
  let observed: string | undefined
  return async ({ op, step, input }: z.output<typeof request>) => {
    if (step !== undefined) {
      if (op === 'local' || op === 'skills' || op === 'mcp') return local.handle(op,step,input)
      if (op === 'pick') return pickPath(step, lifetime)
      if (op === 'imports') return ownerImports(step,input)
      if (op === 'oauth') return oauth.handle(step, input)
      if (op === 'connection' && steps.includes(step)) {
        // Delete is the page's only way to remove a connection. The CLI keeps revoke.
        if (input?.action === 'revoke') return { status:'invalid' }
        if (input?.action === 'sync') return manageSync(step,input)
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
      case 'inventory': return json('inventory')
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

export async function startWebManager(idleMs = 30 * 60_000, consent: Consent = { open:openBrowser },
                                      { port = managerPort }: { port?: number } = {}) {
  const files = assets()
  const secret = randomBytes(32).toString('base64url')
  const oauth = ownerOAuth(consent)
  const lifetimeController = new AbortController()
  const dispatch = actions(oauth, lifetimeController.signal)
  let host = '', closing = false, busy = false, picking = false
  const closed = Promise.withResolvers<void>()
  function close() {
    if (closing) return
    closing = true
    lifetimeController.abort()
    oauth.cancel()
    clearTimeout(idle)
    clearTimeout(lifetime)
    server.close(() => closed.resolve())
  }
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
    if (closing || h.host !== host || (h.origin && h.origin !== 'http://' + host)) return fail(403, 'forbidden')
    if (req.method === 'GET') {
      const file = files.get(req.url!)
      if (!file) return fail(404, 'not_found')
      return res.writeHead(200, { 'Content-Type':file.type + '; charset=utf-8' }).end(file.bytes)
    }
    if (req.method !== 'POST' || req.url !== '/api' || h.origin !== 'http://' + host ||
        h.authorization !== 'Bearer ' + secret || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin'))
      return fail(403, 'forbidden')
    if (h['content-type']?.split(';')[0]?.trim() !== 'application/json') return fail(415, 'json_required')
    const max = 16 * 1024 * 1024
    if (Number(h['content-length']) > max) return fail(413, 'too_large')
    let body
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > max) return fail(413, 'too_large')
        chunks.push(chunk)
      }
      body = request.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    } catch { return fail(400, 'invalid_request') }
    if (closing) return fail(403, 'expired')
    // A native dialog can stay open behind the browser. It must never
    // block manual entry, catalog review, shutdown or session cancellation.
    const picker = body.op === 'pick'
    const passive = (body.op === 'local' && body.step === 'info') ||
      (body.op === 'skills' && (body.step === 'list' || body.step === 'compare')) ||
      (body.op === 'mcp' && (body.step === 'list' || body.step === 'get')) ||
      body.op === 'imports' || (body.op === 'library' && body.step === 'list')
    const exclusive = !picker && !passive && (body.step ? body.step !== 'inspect' :
      !['status', 'inventory', 'logon', 'config'].includes(body.op))
    if ((picker && picking) || (exclusive && busy)) return fail(409, 'busy')
    if (picker) picking = true
    if (exclusive) busy = true
    idle.refresh()
    try {
      const value = body.op === 'close' ? true : await dispatch(body)
      const result = JSON.stringify({ ok:true, value })
      res.writeHead(200, { 'Content-Type':'application/json' }).end(result)
      if (body.op === 'close') close()
    } catch (error) {
      // Do not send arbitrary exceptions, paths, configuration text or the operator's input.
      if (error instanceof StartupError) fail(400, error.code, error.message)
      else fail(400, 'operation_failed')
    } finally {
      if (picker) picking = false
      if (exclusive) busy = false
    }
  })
  host = '127.0.0.1:' + await listenLocal(server, preferredPort(port))
  const idle = setTimeout(close, idleMs)
  const lifetime = setTimeout(close, 8 * 60 * 60_000)
  return { url:'http://' + host + '/#' + secret, close, closed:closed.promise }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--check') {
    assets()
  } else if (!args.length && process.platform === 'win32') {
    const session = await startWebManager()
    try {
      await openBrowser(new URL(session.url))
    } catch { session.close(); process.exitCode = 1 }
  } else process.exitCode = 1
}

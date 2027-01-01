import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hasTunnel } from '../core/tunnel.ts'
import { callNotes } from '../core/last-calls.ts'
import { idleMs, tunnelHost, type TunnelOptions } from './tunnel.ts'
import { isIP } from 'node:net'
import { clearHarnessServed, connectionGuide, instructionsFor, markHarnessServed } from '../core/connection-guide.ts'
import { readPolicy } from '../core/policy-store.ts'
import { runsFreely } from '../core/policy-gate.ts'
import { getSync } from '../core/sync-store.ts'
import { hostVerifier, isHostVerifier, managedAgents } from '../core/grant-life.ts'
import { OwnerError } from '../core/owner-error.ts'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { agents } from '../core/agents.ts'
import { engineLog } from '../log.ts'
import { claim, markPrefix } from '../marks.ts'
import { provide } from './provider.ts'
import { changedNotes } from './changed-notes.ts'
import { requestBytes } from '../worker/protocol.ts'
import { attemptStatus, authorize, metadata, OAuthError, register, token, tokenConnection } from './oauth.ts'
import { approvalPage, noticePage, pageLanguage } from './sign-in-page.ts'
import { config, enrolling, hash, home, noteRefused, openDatabase, otherIssuer, pinIssuer, shutdownCount, stopped } from '../state.ts'
import type { Connection, ConnectionRow } from '../state.ts'

export type ToolProvider = (server: McpServer, connection: Connection) => void
type Access = ConnectionRow & { client: string, expires: number }
export type LocalServices = (context: {
  db: ReturnType<typeof openDatabase>, engine: ReturnType<typeof agents>, dir: string,
  settings: ReturnType<typeof config>, boot: string, generation: number, now: () => number
}) => () => void

export type Options = {
  shareLocalPorts?: boolean, port?: number, local?: boolean,
  provider?: ToolProvider, now?: () => number, generation?: number, tunnel?: TunnelOptions
}

const resourcePath = '/.well-known/oauth-protected-resource'
const routes = new Map([
  [resourcePath, 'GET'], [resourcePath + '/mcp', 'GET'], ['/.well-known/oauth-authorization-server', 'GET'],
  ['/authorize', 'GET'], ['/authorize/status', 'GET'], ['/authorize/complete', 'GET'],
  ['/register', 'POST'], ['/token', 'POST'], ['/mcp', 'POST'],
])

// What the protocol itself reads of a request. Its bearer and the rest stay here.
const protocolHeaders = ({ headers }: IncomingMessage) => new Headers(Object.entries(headers).filter((h): h is [string, string] =>
  typeof h[1] === 'string' && (h[0] === 'content-type' || h[0] === 'accept' || h[0].startsWith('mcp-'))))

// /token names one time-limited secret, so its body stays small.
const tokenBytes = 16384

// The address a caller comes from, only for the limits below and the list of approvals. Nothing is allowed because of it.
// Everything arrives from this PC's own tunnel, so the address stands in a header. Which one is believed follows from the
// configured address, never from what a request brings: Tailscale Funnel (*.ts.net) writes X-Forwarded-For itself, drops
// one the caller sent, and passes on an invented CF-Connecting-IP. Cloudflare does the same with CF-Connecting-IP.
function callerAddress(publicUrl?: string) {
  const header = publicUrl && new URL(publicUrl).hostname.endsWith('.ts.net') ? 'x-forwarded-for' : 'cf-connecting-ip'
  return (req: IncomingMessage) => {
    const named = req.headers[header]
    return typeof named === 'string' && isIP(named) ? named : String(req.socket.remoteAddress)
  }
}

function limiter(perAddress: number, overall = Infinity) {
  const counts = new Map<string, number>()
  let until = 0, total = 0
  return (remote: string, now: number) => {
    if (now >= until) {
      until = now + 60_000
      total = 0
      counts.clear()
    }
    const n = counts.get(remote) ?? 0
    if (total >= overall || n >= perAddress) return false
    counts.set(remote, n + 1)
    total++
    return true
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

function parse(body: string): unknown {
  try { return JSON.parse(body) } catch { throw new OAuthError('invalid_request') }
}

function attemptCookie(req: IncomingMessage, params: URLSearchParams) {
  const page = params.get('page')
  if (!page || !/^[\w-]{12}$/.test(page)) return ''
  const name = 'ilson_attempt_' + page + '='
  return req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(name))?.slice(name.length) ?? ''
}

async function readBody(req: IncomingMessage, res: ServerResponse, max: number) {
  let size = 0
  const pieces: Buffer[] = []
  const tooBig = () => {
    res.setHeader('Connection', 'close')
    res.writeHead(413).end('Body too large')
  }
  const length = Number(req.headers['content-length'])
  // Closing a socket with an unread upload can reset the connection on Windows.
  // Drain a small overrun without keeping it, but never consume an unbounded body.
  if (length > max + 65536) return tooBig()
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (length > max) continue
    if (size > max) return tooBig()
    pieces.push(chunk)
  }
  if (size > max) return tooBig()
  return Buffer.concat(pieces).toString()
}

export async function startRouter(options: Options, localServices: LocalServices) {
  const settings = config()
  const dir = home()
  const db = openDatabase()
  if (!options.local && !settings.publicUrl && !hasTunnel(db)) {
    db.close()
    throw new OwnerError('Set public-url first or use --local', 'public_url_missing')
  }
  const now = options.now ?? Date.now
  const custom = options.provider
  const limits = new Map([
    ['/register', limiter(30, 300)], ['/authorize', limiter(60, 600)], ['/token', limiter(120, 1200)],
  ])
  // Callers of /token who hold a code or refresh token of a connection are counted by that connection and apart from
  // everybody else. Strangers therefore cannot use up what a signed-in client needs to stay signed in.
  const signedIn = limiter(120)
  const caller = callerAddress(settings.publicUrl)
  let issuer = settings.publicUrl ?? ''
  const boot = randomUUID()
  const prefix = markPrefix(dir)
  const localPin = options.shareLocalPorts ? 'local-test' : undefined
  const origin = options.local ? localPin : issuer
  const inflight = new Map<string, number>()
  let total = 0
  let owner
  let generation: number
  try {
    generation = shutdownCount(db)
    if (options.generation !== undefined && generation !== options.generation) throw new Error('Shutdown requested')
    const pinned = String(db.prepare('SELECT origin FROM issuer').get()?.origin)
    if (otherIssuer(db, origin ?? (pinned.startsWith('http://127.0.0.1:') ? pinned : undefined))) {
      throw new OwnerError('This database is pinned to a different issuer', 'issuer_mismatch')
    }
    owner = await claim(prefix, boot)
  } catch (error) {
    db.close()
    throw error
  }
  let engine: ReturnType<typeof agents>
  let closeServices: (() => void) | undefined
  let tunnels: ReturnType<typeof tunnelHost> | undefined
  const noteCall = callNotes(db, now)
  const changed = changedNotes(db, now, settings.limits.answerBytes)
  // The tunnel passes the public name on; a page that reaches loopback under another name is refused.
  const hosts = new Set(settings.publicUrl ? [new URL(settings.publicUrl).host] : [])

  // tunnel: from OpenAI's tunnel client, on a listener of its own that has nothing but the tools.
  async function handle(req: IncomingMessage, res: ServerResponse, tunnel?: typeof tunnels) {
    if (shutdownCount(db) !== generation) return res.writeHead(503, { Connection: 'close' }).end()
    const arrival = Date.now()
    const target = req.url ?? ''
    const index = target.indexOf('?')
    const path = index < 0 ? target : target.slice(0, index)
    const method = tunnel && path !== '/mcp' ? undefined : routes.get(path)
    const id = randomUUID()
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (!method) return res.writeHead(404).end()
    if (tunnel ? !tunnel.accepts(req) : !hosts.has(req.headers.host ?? '')) return res.writeHead(421).end('Unknown host')
    if (req.method !== method) return res.writeHead(405, { Allow: method }).end()
    if (path === '/mcp' && req.headers.origin !== undefined) return res.writeHead(403).end('Origin refused')
    const language = pageLanguage(req.headers['accept-language'])
    if ((path === '/authorize' || path === '/register') && !enrolling(db, now())) {
      noteRefused(db, now())
      if (path === '/authorize') return noticePage(res, 'closed', language)
      return res.writeHead(403, { 'Content-Type': 'text/plain' })
        .end('Not accepting new connections. Press "New connection" in the Ilson window on the PC, then connect again.')
    }
    let row: Access | undefined
    if (path === '/mcp') res.once('close', () => noteCall(row?.id, res.writableFinished ? res.statusCode : 0, Date.now() - arrival))
    const remote = caller(req)
    const limit = limits.get(path)
    if (limit && path !== '/token' && !limit(remote, now())) {
      res.setHeader('Retry-After', '60')
      return path === '/authorize' ? noticePage(res, 'busy', language) : res.writeHead(429).end('Try again later')
    }
    if (path === '/mcp') {
      // Tokens expire by time or with their connection. Check on arrival and recheck connection, grant, ceiling and stop during the call.
      const access = req.headers.authorization?.match(/^Bearer +([\w-]{43})$/i)?.[1]
      if (tunnel) row = tunnelAccess(tunnel.connection(access ?? ''))
      else if (access) row = db.prepare('SELECT id,label,ceiling,client,expires FROM tokens ' +
        'JOIN connections ON tokens.connection=connections.id ' +
        "WHERE token_hash=? AND kind='access' AND expires>? AND NOT revoked " +
        'AND NOT ' + isHostVerifier('connections.id'))
        .get(hash(access), now()) as Access | undefined
      if (!row) {
        if (!tunnel) res.setHeader('WWW-Authenticate', 'Bearer resource_metadata="' + issuer + resourcePath + '"')
        return res.writeHead(401, { Connection: 'close' }).end()
      }
      const key = row.id
      const count = inflight.get(key) ?? 0
      if (count >= 72) return res.writeHead(503, { 'Retry-After': '1', Connection: 'close' }).end()
      inflight.set(key, count + 1)
      res.once('close', () => {
        const remaining = inflight.get(key)! - 1
        if (remaining) inflight.set(key, remaining)
        else inflight.delete(key)
      })
    }
    // /token does nothing while its body arrives, so it takes no place that a call of a connection may need.
    if (method === 'POST' && path !== '/token') {
      if (total >= 144) return res.writeHead(503, { 'Retry-After': '1', Connection: 'close' }).end()
      total++
      res.once('close', () => { total-- })
    }
    const timeout = () => {
      if (!res.headersSent) res.writeHead(408, { Connection: 'close' }).end()
    }
    const timer = setTimeout(timeout, Math.max(0, arrival + 15000 - Date.now()))
    try {
      const body = method === 'GET' ? '' : await readBody(req, res, path === '/mcp' ? requestBytes : path === '/token' ? tokenBytes : 65536)
      clearTimeout(timer)
      if (body === undefined || res.headersSent || res.destroyed) return
      if (Date.now() >= arrival + 15000) return timeout()
      if (path === '/token') {
        const connection = tokenConnection(db, new URLSearchParams(body), now())
        if (!(connection ? signedIn(connection, now()) : limit!(remote, now())))
          return res.writeHead(429, { 'Retry-After': '60' }).end('Try again later')
      }
      const params = new URLSearchParams(index < 0 ? '' : target.slice(index + 1))
      return await route(req, res, path, body, params, remote, now(), id, arrival, row)
    } catch (error) {
      throw error
    } finally { clearTimeout(timer) }
  }

  const tunnelAccess = (id?: string) => id === undefined ? undefined : db.prepare('SELECT id,label,ceiling,client,? AS expires FROM connections ' +
    'WHERE id=? AND activated AND NOT revoked').get(now() + 3600_000, id) as Access | undefined

  async function route(req: IncomingMessage, res: ServerResponse, path: string, body: string, params: URLSearchParams,
                       remote: string, time: number, id: string, arrival: number, row?: Access) {
    const language = pageLanguage(req.headers['accept-language'])
    switch (path) {
      case '/register': {
        const request = parse(body)
        return json(res, 201, register(db, settings.redirectHosts, request, now))
      }
      case '/authorize': {
        const page = authorize(db, params, issuer, remote, now)
        if (!page) return noticePage(res, 'busy', language)
        return approvalPage(res, page.number, page.attempt, issuer.startsWith('https:'), language)
      }
      case '/authorize/status':
        return json(res, 200, attemptStatus(db, attemptCookie(req, params), time))
      case '/authorize/complete': {
        const result = attemptStatus(db, attemptCookie(req, params), time, issuer)
        if (!result.location) return noticePage(res, result.status === 'denied' ? 'denied' : 'expired', language)
        return res.writeHead(302, { Location: result.location }).end()
      }
      case '/token': {
        const form = new URLSearchParams(body)
        return json(res, 200, token(db, form, req.headers.authorization, issuer, time))
      }
      case '/mcp': {
        let rpc: unknown
        try { rpc = JSON.parse(body) } catch { /* Authentication takes precedence over malformed JSON. */ }
        if (Array.isArray(rpc)) return json(res, 400, {
          jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one request at a time' },
        })
        if (!row || hostVerifier(db, row.id))
          return res.writeHead(401).end()
        const method = (rpc as { method?: string })?.method
        if (stopped(db) && (custom || method !== 'tools/call')) {
          return json(res, 503, { error: 'Stopped by the owner' })
        }
        if (rpc === undefined) return json(res, 400, { error: 'invalid_request' })
        const discover = method === 'server/discover'
        const policy = !custom && !discover ? readPolicy(db,row.id) : undefined
        const instructions = !custom && discover ? instructionsFor(db,row.id) : undefined
        const server = new McpServer({ name: 'ilson', version: '0.1.15' }, instructions ? { instructions } : undefined)
        const controller = new AbortController()
        if (res.destroyed) return
        res.once('close', () => { if (!res.writableFinished) controller.abort() })
        const defaultAgent = !custom && !policy && method === 'tools/list' ? managedAgents(db,row.id,'full')[0]?.agent : undefined
        // Where each read waits for the owner's word, a list of skills and servers would only invite questions.
        const skills = policy && runsFreely(policy)
          ? async () => (await import('../worker/sync-catalog.ts')).catalogIndex(getSync(db, row.id)) : undefined
        const provider = custom ?? provide(engine, arrival, controller.signal, () => connectionGuide(db, row.id), defaultAgent, policy, skills, changed)
        provider(server, { id: row.id, label: row.label, ceiling: JSON.parse(row.ceiling) })
        const reply = await createMcpHandler(() => server, { legacy: 'reject', maxSubscriptions: 0 }).fetch(
          new Request('http://ilson/mcp', { method: 'POST', headers: protocolHeaders(req), signal: controller.signal }),
          { parsedBody: rpc, authInfo: { token: '', clientId: row.client, scopes: ['mcp'], extra: { id } } })
        const sent = Buffer.from(await reply.arrayBuffer())
        if (!res.destroyed) res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(sent)
        return
      }
      default: return json(res, 200, metadata(issuer, path))
    }
  }

  const answer = (req: IncomingMessage, res: ServerResponse, tunnel?: typeof tunnels) => {
    handle(req, res, tunnel).catch(error => {
      if (res.headersSent) return res.destroy()
      if (error instanceof OAuthError) {
        const status = error.message === 'invalid_client' ? 401 : error.message === 'enrollment_closed' ? 403 : 400
        return json(res, status, { error: error.message })
      }
      json(res, 500, { error: 'server_error' })
    })
  }
  const http = createServer((req, res) => answer(req, res))
  http.keepAliveTimeout = idleMs
  const closed = Promise.withResolvers<void>()
  http.once('close', async () => {
    try { closeServices?.() } catch { engineLog('Local service shutdown failed') }
    // A tunnel can take time to terminate. Begin the worker drain independently; both still need the database.
    try {
      await Promise.all([
        tunnels?.close().catch(() => engineLog('Tunnel shutdown failed')),
        engine?.close().catch(() => engineLog('Worker shutdown failed')),
      ])
    } finally {
      // After the router row stops counting as live, so a live boot is never seen without its marker.
      // Also after a partial start. A database fault only leaves a stale marker the next start replaces.
      try { clearHarnessServed(db, boot) } catch { engineLog('Router could not clear its guide marker') }
      try { db.close() } finally { owner.close(); closed.resolve() }
    }
  })
  await new Promise<void>((resolve, reject) => {
    if (shutdownCount(db) !== generation) return reject(new Error('Shutdown requested'))
    http.once('error', reject)
    http.listen(options.port ?? settings.port, '127.0.0.1', () => {
      http.off('error', reject)
      resolve()
    })
  }).catch(error => { db.close(); owner.close(); throw error })
  const address = http.address()!
  if (typeof address === 'string') throw new Error('Expected a TCP port')
  const url = 'http://127.0.0.1:' + address.port
  try {
    if (shutdownCount(db) !== generation) throw new Error('Shutdown requested')
    if (options.local || issuer) pinIssuer(db, origin ?? url)
    // Before agents() writes the router row, so a live boot is never seen without its marker.
    if (!custom) markHarnessServed(db, boot)
    engine = agents(db, dir, settings, prefix, boot, now)
    if (!custom) closeServices = localServices({ db, engine, dir, settings, boot, generation, now })
    if (!custom) tunnels = tunnelHost(db, dir, (req, res) => answer(req, res, tunnels), options.tunnel)
  } catch (error) {
    http.close()
    await closed.promise
    throw error
  }
  // Without a public address there is no sign-in either, and nothing to answer here.
  if (options.local || issuer) hosts.add('127.0.0.1:' + address.port).add('localhost:' + address.port)
  const timer = setInterval(() => {
    try {
      if (shutdownCount(db) === generation) return
    } catch {
      engineLog('Router shutdown poll failed, retrying')
      return
    }
    clearInterval(timer)
    http.close()
    http.closeAllConnections()
  }, 500)
  http.once('close', () => clearInterval(timer))
  if (options.local) issuer = url
  return { http, url, workers: engine.workers, closed: closed.promise }
}

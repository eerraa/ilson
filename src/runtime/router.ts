import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { clearHarnessServed, connectionGuide, markHarnessServed } from '../core/connection-guide.ts'
import { readPolicy } from '../core/policy-store.ts'
import { runsFreely } from '../core/policy-gate.ts'
import { getSync } from '../core/sync-store.ts'
import { clientInstructions } from '../project-guidance.ts'
import { hostVerifier, isHostVerifier, managedAgents } from '../core/grant-life.ts'
import { OwnerError } from '../core/owner-error.ts'
import { McpServer } from '@modelcontextprotocol/server'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { agents } from '../core/agents.ts'
import { engineLog } from '../log.ts'
import { claim, markPrefix } from '../marks.ts'
import { provide } from './provider.ts'
import { requestBytes } from '../worker/protocol.ts'
import { approvalPage, attemptStatus, authorize, metadata, OAuthError, register, token } from './oauth.ts'
import { logRequest, probe, registrationDetails, rpcDetails } from './probe.ts'
import { config, enrolling, hash, home, openDatabase, pinIssuer, shutdownCount, stopped } from '../state.ts'
import type { Connection, ConnectionRow } from '../state.ts'

export type ToolProvider = (server: McpServer, connection: Connection) => void
type Access = ConnectionRow & { client: string, expires: number }
export type LocalServices = (context: {
  db: ReturnType<typeof openDatabase>, engine: ReturnType<typeof agents>, dir: string,
  settings: ReturnType<typeof config>, boot: string, generation: number, now: () => number
}) => () => void

export type Options = {
  shareLocalPorts?: boolean, port?: number, local?: boolean, probe?: boolean,
  provider?: ToolProvider, now?: () => number, generation?: number
}

const resourcePath = '/.well-known/oauth-protected-resource'
const routes = new Map([
  [resourcePath, 'GET'], [resourcePath + '/mcp', 'GET'], ['/.well-known/oauth-authorization-server', 'GET'],
  ['/authorize', 'GET'], ['/authorize/status', 'GET'], ['/authorize/complete', 'GET'],
  ['/register', 'POST'], ['/token', 'POST'], ['/mcp', 'POST'],
])

function limiter(perAddress: number, overall: number) {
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

// For the probe log: what a vendor's client sends at sign-in, with opaque values as lengths only.
const shown = new Set(['client_id', 'redirect_uri', 'response_type', 'scope', 'resource', 'code_challenge_method', 'grant_type'])
function fields(params: URLSearchParams) {
  return Object.fromEntries(Array.from(params, ([name, value]) =>
    [name, shown.has(name) ? value.slice(0, 200) : { length: value.length }]))
}

async function readBody(req: IncomingMessage, res: ServerResponse, max: number, log?: object) {
  let size = 0
  const pieces: Buffer[] = []
  const tooBig = (bytes: number) => {
    res.setHeader('Connection', 'close')
    if (log) Object.assign(log, { bodyBytes: bytes })
    res.writeHead(413).end('Body too large')
  }
  const length = Number(req.headers['content-length'])
  // Closing a socket with an unread upload can reset the connection on Windows.
  // Drain a small overrun without keeping it, but never consume an unbounded body.
  if (length > max + 65536) return tooBig(length)
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (length > max) continue
    if (size > max) return tooBig(size)
    pieces.push(chunk)
  }
  if (size > max) return tooBig(size)
  if (log) Object.assign(log, { bodyBytes: size })
  return Buffer.concat(pieces).toString()
}

export async function startRouter(options: Options, localServices: LocalServices) {
  const settings = config()
  if (!options.local && !settings.publicUrl) throw new OwnerError('Set public-url first or use --local', 'public_url_missing')
  const dir = home()
  const db = openDatabase()
  const now = options.now ?? Date.now
  const custom = options.probe ? probe : options.provider
  const limits = new Map([
    ['/register', limiter(30, 300)], ['/authorize', limiter(60, 600)], ['/token', limiter(120, 1200)],
  ])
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
    const pinned = db.prepare('SELECT origin FROM issuer').get()
    if (pinned && (origin ? pinned.origin !== origin : !String(pinned.origin).startsWith('http://127.0.0.1:'))) {
      throw new OwnerError('This database is pinned to a different issuer', 'issuer_mismatch')
    }
    owner = await claim(prefix, boot)
  } catch (error) {
    db.close()
    throw error
  }
  let engine: ReturnType<typeof agents>
  let closeServices: (() => void) | undefined
  // The tunnel passes the public name on; a page that reaches loopback under another name is refused.
  const hosts = new Set(settings.publicUrl ? [new URL(settings.publicUrl).host] : [])

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (shutdownCount(db) !== generation) return res.writeHead(503, { Connection: 'close' }).end()
    const arrival = Date.now()
    const target = req.url ?? ''
    const index = target.indexOf('?')
    const path = index < 0 ? target : target.slice(0, index)
    const method = routes.get(path)
    const id = randomUUID()
    const log = options.probe ? logRequest(dir, req, res, path, !!method, id) : undefined
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (!method) return res.writeHead(404).end()
    if (!hosts.has(req.headers.host ?? '')) return res.writeHead(421).end('Unknown host')
    if (req.method !== method) return res.writeHead(405, { Allow: method }).end()
    if (path === '/mcp' && req.headers.origin !== undefined) return res.writeHead(403).end('Origin refused')
    if ((path === '/register' || path === '/authorize') && !enrolling(db, now())) {
      return res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Enrollment is closed. The owner opens it on the PC.')
    }
    const remote = String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress)
    const limit = limits.get(path)
    if (limit && !limit(remote, now())) return res.writeHead(429, { 'Retry-After': '60' }).end('Try again later')
    let row: Access | undefined
    if (path === '/mcp') {
      // Tokens expire by time or with their connection. Check on arrival and recheck connection, grant, ceiling and stop during the call.
      const access = req.headers.authorization?.match(/^Bearer +([\w-]{43})$/i)?.[1]
      if (access) row = db.prepare('SELECT id,label,ceiling,client,expires FROM tokens ' +
        'JOIN connections ON tokens.connection=connections.id ' +
        "WHERE token_hash=? AND kind='access' AND expires>? AND NOT revoked " +
        'AND NOT ' + isHostVerifier('connections.id'))
        .get(hash(access), now()) as Access | undefined
      if (!row) {
        res.setHeader('WWW-Authenticate', 'Bearer resource_metadata="' + issuer + resourcePath + '"')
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
    if (method === 'POST') {
      if (total >= 144) return res.writeHead(503, { 'Retry-After': '1', Connection: 'close' }).end()
      total++
      res.once('close', () => { total-- })
    }
    const timeout = () => {
      if (!res.headersSent) res.writeHead(408, { Connection: 'close' }).end()
    }
    const timer = setTimeout(timeout, Math.max(0, arrival + 15000 - Date.now()))
    try {
      const body = method === 'GET' ? '' : await readBody(req, res, path === '/mcp' ? requestBytes : 65536, log)
      clearTimeout(timer)
      if (body === undefined || res.headersSent || res.destroyed) return
      if (Date.now() >= arrival + 15000) return timeout()
      const params = new URLSearchParams(index < 0 ? '' : target.slice(index + 1))
      return await route(req, res, path, body, params, remote, now(), id, arrival, row, log)
    } catch (error) {
      if (log) Object.assign(log, { error: error instanceof OAuthError ? error.message : 'server_error' })
      throw error
    } finally { clearTimeout(timer) }
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string, body: string, params: URLSearchParams,
                       remote: string, time: number, id: string, arrival: number, row?: Access, log?: object) {
    switch (path) {
      case '/register': {
        const request = parse(body)
        if (log) Object.assign(log, { registration: registrationDetails(request) })
        return json(res, 201, register(db, settings.redirectHosts, request, now))
      }
      case '/authorize': {
        if (log) Object.assign(log, { query: fields(params) })
        const page = authorize(db, params, issuer, remote, now)
        if (!page) return res.writeHead(429, { 'Content-Type': 'text/plain' }).end('Try again later')
        return approvalPage(res, page.code, page.attempt, issuer.startsWith('https:'))
      }
      case '/authorize/status':
        return json(res, 200, attemptStatus(db, attemptCookie(req, params), time))
      case '/authorize/complete': {
        const result = attemptStatus(db, attemptCookie(req, params), time, issuer)
        if (!result.location) return res.writeHead(400, { 'Content-Type': 'text/plain' }).end(result.status)
        return res.writeHead(302, { Location: result.location }).end()
      }
      case '/token': {
        const form = new URLSearchParams(body)
        if (log) Object.assign(log, { form: fields(form) })
        return json(res, 200, token(db, form, req.headers.authorization, issuer, time))
      }
      case '/mcp': {
        let rpc: unknown
        try { rpc = JSON.parse(body) } catch { /* Authentication takes precedence over malformed JSON. */ }
        if (Array.isArray(rpc)) return json(res, 400, {
          jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one request at a time' },
        })
        if (log) Object.assign(log, { rpc: rpcDetails(rpc) })
        if (!row || hostVerifier(db, row.id))
          return res.writeHead(401).end()
        const access = req.headers.authorization!.slice(-43)
        const method = (rpc as { method?: string })?.method
        if (stopped(db) && (custom || method !== 'tools/call')) {
          return json(res, 503, { error: 'Stopped by the owner' })
        }
        if (rpc === undefined) return json(res, 400, { error: 'invalid_request' })
        const auth = { token: access, clientId: row.client, scopes: ['mcp'], expiresAt: row.expires / 1000, extra: { id } }
        const policy = !custom ? readPolicy(db,row.id) : undefined
        const instructions = !custom && method === 'initialize'
          ? clientInstructions(db,row.id,policy) : undefined
        const server = new McpServer({ name: 'ilson', version: '0.1.4' }, instructions ? { instructions } : undefined)
        const controller = new AbortController()
        if (res.destroyed) return
        res.once('close', () => { if (!res.writableFinished) controller.abort() })
        const defaultAgent = !custom && !policy && method === 'tools/list' ? managedAgents(db,row.id,'full')[0]?.agent : undefined
        // Where each read waits for the owner's word, a list of skills and servers would only invite questions.
        const skills = policy && runsFreely(policy)
          ? async () => (await import('../worker/sync-catalog.ts')).catalogIndex(getSync(db, row.id)) : undefined
        const provider = custom ?? provide(engine, arrival, controller.signal, () => connectionGuide(db, row.id), defaultAgent, policy, skills)
        provider(server, { id: row.id, label: row.label, ceiling: JSON.parse(row.ceiling) })
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined, enableJsonResponse: true,
        })
        try {
          await server.connect(transport)
          await transport.handleRequest(Object.assign(req, { auth }), res, rpc)
        } finally {
          await server.close()
        }
        return
      }
      default: return json(res, 200, metadata(issuer, path))
    }
  }

  const http = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent) return res.destroy()
      if (error instanceof OAuthError) {
        const status = error.message === 'invalid_client' ? 401 : error.message === 'enrollment_closed' ? 403 : 400
        return json(res, status, { error: error.message })
      }
      json(res, 500, { error: 'server_error' })
    })
  })
  const closed = Promise.withResolvers<void>()
  http.once('close', async () => {
    closeServices?.()
    try { await engine?.close() } finally {
      // After the router row stops counting as live, so a live boot is never seen without its marker.
      // Also after a partial start. A database fault only leaves a stale marker the next start replaces.
      try { clearHarnessServed(db, boot) } catch { engineLog('Router could not clear its guide marker') }
      db.close()
      owner.close()
      closed.resolve()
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
    pinIssuer(db, origin ?? url)
    // Before agents() writes the router row, so a live boot is never seen without its marker.
    if (!custom) markHarnessServed(db, boot)
    engine = agents(db, dir, settings, prefix, boot, now)
    if (!custom) closeServices = localServices({ db, engine, dir, settings, boot, generation, now })
  } catch (error) {
    http.close()
    await closed.promise
    throw error
  }
  hosts.add('127.0.0.1:' + address.port).add('localhost:' + address.port)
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

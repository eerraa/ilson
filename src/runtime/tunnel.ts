// Runs OpenAI's tunnel client, one process for each connection that has a tunnel. It asks OpenAI for work and passes it to a
// listener of its own on this PC, never to the port that a public address leads to. The two cannot be mixed up: that port
// does not know the bearers here, and this one takes nothing else. A bearer is made for each start, is held in memory only and
// stands for one connection. Somebody in ChatGPT can send a bearer of their own, which the client then passes on instead;
// it is unknown here and refused. How the client is started (its own local bearer, secrets through the environment) follows
// GPTWebCodex.
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { isTunnel, noteTunnel, stateKey, type TunnelState } from '../core/tunnel.ts'
import { engineLog } from '../log.ts'
import { hash, random } from '../state.ts'
import { unprotect } from '../worker/mcp-http.ts'

// program: with its first arguments. every: how often to look. pause: the first rest before a new start, up to a minute.
// silent: how long the client may leave the health question unanswered.
// Tailscale, cloudflared and Go programs in general keep an idle connection for 90 seconds and cannot repeat a call that was
// cut off. A server that closes it sooner, as Node does after five seconds, now and then loses a call without a trace.
export const idleMs = 120_000

export type TunnelOptions = { program?: string[], every?: number, pause?: number, silent?: number }
type Row = { id: string, client: string, tunnel_key: string }
type Client = { row: Row, again: number, pause: number, child?: ChildProcess, closed?: Promise<number | null>, retiring?: boolean, mute?: number, bearer?: string, file?: string, state?: TunnelState }

const shipped = [resolve(import.meta.dirname, '../../bin/tools/tunnel-client-runtime.exe'), 'run']
// Funnel, Cloudflare and usual proxies add these. OpenAI passes on others of its own, such as x-forwarded-client-cert.
const forwarded = ['tailscale-funnel-request', 'x-forwarded-for', 'cf-connecting-ip', 'forwarded']
const health = z.looseObject({ status:z.string(), details:z.looseObject({ http_status:z.number().optional() }).optional() })

// Only what the client needs. Its own settings can come from the environment too, and those of this PC must not reach it.
function environment(key: string, bearer: string) {
  const { SystemRoot, SystemDrive, TEMP, TMP, HTTPS_PROXY, HTTP_PROXY, NO_PROXY } = process.env
  return { SystemRoot, SystemDrive, TEMP, TMP, HTTPS_PROXY, HTTP_PROXY, NO_PROXY:[NO_PROXY, '127.0.0.1'].filter(Boolean).join(),
    ILSON_TUNNEL_KEY:key, ILSON_TUNNEL_BEARER:'Bearer ' + bearer }
}

export function tunnelHost(db: DatabaseSync, dir: string, listener: RequestListener, { program = shipped, every = 1000, pause = 1000, silent = 60_000 }: TunnelOptions = {}) {
  const clients = new Map<string, Client>(), bearers = new Map<string, string>()
  const staleFiles = new Set<string>()
  const server = createServer(listener)
  server.keepAliveTimeout = idleMs
  let host = '', closing = false, timer: NodeJS.Timeout | undefined
  db.prepare("DELETE FROM numbers WHERE name GLOB ? || '*'").run(stateKey)

  function note(client: Client, state: TunnelState) {
    if (client.state === state) return
    noteTunnel(db, client.row.id, state)
    client.state = state
  }
  function cleanFiles() {
    for (const file of staleFiles) {
      try { rmSync(file, { force:true }); staleFiles.delete(file) } catch { /* Retry after a temporary lock. */ }
    }
  }
  function end(client: Client) {
    client.retiring = true
    if (client.bearer) bearers.delete(client.bearer)
    if (client.child) {
      // Keep the slot and handle until 'close', even if the health file or database is locked.
      try { client.child.kill() } catch { /* Still tracked for the next attempt. */ }
      return
    }
    try {
      db.prepare('DELETE FROM numbers WHERE name=?').run(stateKey + client.row.id)
      clients.delete(client.row.id)
    } catch { /* Retain this entry for the next tick. Other clients can still end. */ }
  }

  async function start(client: Client) {
    client.again = Infinity
    const { row } = client, current = () => !closing && !client.retiring && clients.get(row.id) === client
    const rest = (state: TunnelState, ms: number) => {
      client.again = performance.now() + ms
      note(client, state)
    }
    const key = await unprotect(row.tunnel_key).catch(() => undefined)
    if (!current()) return
    if (!key) return rest('secret', 60_000)
    const bearer = random(), file = join(dir, 'tunnel-' + random().slice(0, 12) + '.url'), began = performance.now()
    Object.assign(client, { bearer:hash(bearer), file, mute:undefined })
    bearers.set(hash(bearer), row.id)
    // Only the main channel: the client's own tool for calling other addresses stays unreachable.
    const child = client.child = spawn(program[0]!, [...program.slice(1),
      '--control-plane.tunnel-id', row.client.slice('tunnel:'.length), '--control-plane.api-key', 'env:ILSON_TUNNEL_KEY',
      '--control-plane.poll-channel', 'main', '--control-plane.initial-poll-timeout', '1s', '--mcp.server-url', 'url=http://' + host + '/mcp,channel=main',
      '--mcp.extra-headers', 'Authorization: env:ILSON_TUNNEL_BEARER', '--mcp.oauth-discovery', 'disabled',
      '--mcp.max-concurrent-requests', '64', '--health.listen-addr', '127.0.0.1:0', '--health.url-file', file, '--log.format', 'json', '--log.level', 'warn'],
    { env:environment(key, bearer), windowsHide:true, stdio:'ignore' })
    // A spawn/kill error is not itself proof that the child closed.
    child.on('error', () => {})
    const code = await (client.closed = new Promise<number | null>(done => child.once('close', done)))
    client.child = undefined
    bearers.delete(hash(bearer))
    staleFiles.add(file)
    if (!current()) return
    if (performance.now() - began >= 60_000) client.pause = pause
    engineLog('Tunnel client exited', { code, retryMs:client.pause })
    rest('stopped', client.pause)
    client.pause = Math.min(client.pause * 2, 60_000)
  }

  async function look(client: Client) {
    if (!client.child || client.retiring) return
    try {
      const url = readFileSync(client.file!, 'utf8').trim()
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('No address yet')
      const answer = await fetch(url + '/health/control-plane', { signal:AbortSignal.timeout(2000) })
      const { status, details } = health.parse(await answer.json()), code = details?.http_status
      client.mute = undefined
      if (client.child && !client.retiring && clients.get(client.row.id) === client) note(client, status === 'ok' ? 'online' : status !== 'degraded' ? 'starting' :
        code === 401 || code === 403 ? 'key' : code === 404 ? 'tunnel' : code ? 'service' : 'network')
    } catch {
      // Not up yet, or going down: its end is noticed by itself. One that hangs does not end, takes no calls and would be
      // shown as online for ever: ending it brings a new start.
      client.mute ??= performance.now()
      if (!client.child || client.retiring || performance.now() - client.mute < silent) return
      if (client.state !== 'stopped') engineLog('Tunnel client gave no sign of life')
      note(client, 'stopped')
      try { client.child.kill() } catch { /* The next look tries again. */ }
    }
  }

  async function tick() {
    try {
      cleanFiles()
      const rows = db.prepare(`SELECT id,client,tunnel_key FROM connections WHERE activated AND NOT revoked AND tunnel_key IS NOT NULL AND ${isTunnel}`).all() as Row[]
      const wanted = new Map(rows.map(row => [row.id, row]))
      for (const client of [...clients.values()]) if (client.retiring || wanted.get(client.row.id)?.tunnel_key !== client.row.tunnel_key) end(client)
      if (rows.length && !host) {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        host = '127.0.0.1:' + (server.address() as AddressInfo).port
      }
      if (closing) return
      for (const row of rows) if (!clients.has(row.id)) {
        const client: Client = { row, again:0, pause }
        clients.set(row.id, client)
        note(client, 'starting')
      }
      for (const client of clients.values()) if (!client.retiring && client.again <= performance.now()) start(client).catch(() => { client.again = performance.now() + 60_000 })
      await Promise.all([...clients.values()].map(look))
    } catch { /* The next look tries again. */ }
    if (!closing) timer = setTimeout(tick, every)
  }
  void tick()

  return {
    accepts: ({ headers }: IncomingMessage) => headers.host === host && !forwarded.some(name => name in headers),
    connection: (bearer: string) => bearers.get(hash(bearer)),
    async close() {
      closing = true
      clearTimeout(timer)
      const retiring = [...clients.values()]
      for (const client of retiring) end(client)
      server.close()
      server.closeAllConnections()
      // The regular tick is stopped. A kill can fail temporarily, so keep trying until close.
      const retry = setInterval(() => { for (const client of retiring) if (client.child) end(client) }, every)
      try { await Promise.all(retiring.map(c => c.closed)) } finally { clearInterval(retry) }
      for (const client of clients.values()) end(client)
      cleanFiles()
      if (clients.size || staleFiles.size) engineLog('Tunnel state cleanup incomplete at shutdown')
    },
  }
}

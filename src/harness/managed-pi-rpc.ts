// Local owner IPC. Only the private Ilson home is shared with the router.
// No MCP credentials, user configuration or new network endpoint. The router
// derives all authority from the live binding, never from a model's arguments.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Agents } from '../core/agents.ts'
import { epoch, hasTable, requireLive } from './managed-store.ts'
import { readGrantStopStatus } from '../core/grant-stop.ts'
import { hash, snapshotAt, stopCount } from '../state.ts'
import { checkPermission } from '../grants.ts'
import { tools } from '../tools.ts'
import { requestBytes, schemas } from '../worker/protocol.ts'

export const readTools = ['pc_read', 'pc_glob', 'pc_grep'] as const
const request = z.strictObject({ name: z.enum(readTools), arguments: z.record(z.string(), z.unknown()) })

export function managedRpc(db: DatabaseSync, runId: string, attemptId: string, signal: AbortSignal) {
  // Short-lived slots, not a retry queue. A router restart invalidates every slot.
  db.exec(`CREATE TABLE IF NOT EXISTS managed_pi_rpc (
    id TEXT PRIMARY KEY, boot TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    expires INTEGER NOT NULL, request TEXT, answer TEXT
  ) STRICT`)
  const boot = db.prepare('SELECT boot FROM router WHERE id=1').get()?.boot
  if (!boot) throw Error('Router unavailable')
  return async (method: string, params: object, abort?: AbortSignal) => {
    signal.throwIfAborted()
    if (method === 'tools/list') return { tools: tools.filter(t => readTools.some(name => name === t.name)) }
    const body = JSON.stringify(request.parse(params))
    if (method !== 'tools/call' || Buffer.byteLength(body) > requestBytes) throw Error('Invalid request')
    const id = randomUUID(), end = Date.now() + 60000
    const stop = abort ? AbortSignal.any([signal, abort]) : signal
    stop.throwIfAborted()
    db.prepare('INSERT INTO managed_pi_rpc VALUES(?,?,?,?,?,?,NULL)').run(id, boot, runId, attemptId, end, body)
    try {
      const poll = db.prepare('SELECT answer FROM managed_pi_rpc WHERE id=? AND boot=(SELECT boot FROM router WHERE id=1)')
      while (Date.now() < end) {
        await delay(40, undefined, { signal: stop })
        const row = poll.get(id)
        if (!row || row.answer === 'null') break
        if (typeof row.answer === 'string') return JSON.parse(row.answer)
      }
      throw Error('Ilson request interrupted')
    } finally { db.prepare('DELETE FROM managed_pi_rpc WHERE id=?').run(id) }
  }
}

// Only claim a slot once. Recheck the session before releasing any result.
export function servePiReads(db: DatabaseSync, engine: Agents, boot: string, now: () => number) {
  const stop = new AbortController()
  async function serve(row: Record<string, unknown>) {
    const id = String(row.id), run = String(row.run_id), attempt = String(row.attempt_id)
    let answer = 'null'
    // One read snapshot, with the time read inside it.
    const current = () => snapshotAt(db, now, time => {
      const b = requireLive(db, run, attempt, time)
      if (b.mode !== 'pi_bridge' || b.session_attempt !== attempt || b.status !== 'running' ||
          !b.exchange_connection || !b.exchange_agent ||
          readGrantStopStatus(db, b.exchange_connection, b.exchange_agent, time)) throw Error('Inactive session')
      const peer = checkPermission(db, b.exchange_connection, b.exchange_agent, time, stopCount(db), true)
      if (!peer || peer.root !== b.exchange_dir || 'grant:' + peer.edition !== b.exchange_generation ||
          epoch(db, b.exchange_connection) !== b.exchange_epoch) throw Error('Exchange changed')
      return b
    })
    try {
      const { name: tool, arguments: { agent, ...args } } = request.parse(JSON.parse(String(row.request)))
      const b = current()
      if (agent !== b.worker_agent || !schemas[tool].safeParse(args).success) return
      const result = await engine.call({ connection: b.connection, agent, tool, args,
        scope: hash(attempt), arrival: Date.now(), signal: stop.signal })
      if (stop.signal.aborted) return
      current()
      const { ok, ...error } = result
      const text = JSON.stringify(result.ok ? result.result : error)
      answer = JSON.stringify({ isError: !ok, content: [{ type: 'text', text }, ...(result.ok ? result.images ?? [] : [])] })
    } finally {
      if (!stop.signal.aborted) db.prepare('UPDATE managed_pi_rpc SET answer=? WHERE id=? AND boot=?').run(answer, id, boot)
    }
  }
  // Match the router heartbeat while idle. Only a live, recently active
  // exchange needs a faster poll. No writes on an unused installation.
  let fastUntil = 0
  let timer = setTimeout(poll, 1000)
  function poll() {
    try {
      const time = Date.now()
      if (hasTable(db, 'managed_pi_rpc')) {
        if (db.prepare('SELECT 1 FROM managed_pi_rpc WHERE expires<=? OR boot<>?').get(time, boot))
          db.prepare('DELETE FROM managed_pi_rpc WHERE expires<=? OR boot<>?').run(time, boot)
        // Claim with a compare-and-set, retaining the request only in memory.
        for (const row of db.prepare('SELECT * FROM managed_pi_rpc WHERE request IS NOT NULL AND boot=? LIMIT 8').all(boot)) {
          fastUntil = time + 5000
          if (db.prepare('UPDATE managed_pi_rpc SET request=NULL WHERE id=? AND request IS NOT NULL').run(row.id!).changes)
            void serve(row).catch(() => {})
        }
      }
    } catch { /* Retry the poll only. A claimed request is never replayed. */ }
    finally { if (!stop.signal.aborted) timer = setTimeout(poll, Date.now() < fastUntil ? 80 : 1000) }
  }
  return () => { clearTimeout(timer); stop.abort() }
}

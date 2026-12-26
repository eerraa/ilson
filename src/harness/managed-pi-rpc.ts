// Local owner IPC. Only the private Ilson home is shared with the router.
// No MCP credentials, user configuration or new network endpoint. The router
// derives all authority from the live binding, never from a model's arguments.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Agents } from '../core/agents.ts'
import { acceptanceLocked, epoch, hasTable, requireLive } from './managed-store.ts'
import { managedWorkerCurrent } from './managed-mcp.ts'
import { readGrantStopStatus } from '../core/grant-stop.ts'
import { hash, snapshotAt, stopCount, transactionAt, type Clock } from '../state.ts'
import { checkPermission } from '../grants.ts'
import { tools } from '../tools.ts'
import { requestBytes, schemas } from '../worker/protocol.ts'

export const readTools = ['pc_read', 'pc_glob', 'pc_grep'] as const
const request = z.strictObject({ name: z.enum(readTools), arguments: z.record(z.string(), z.unknown()) })

// A model peer reads through a separate, explicit registration. A missing exchange alone never
// selects this path, and an ordinary exchange read never serves a registered attempt.
// Rows are tombstones: an attempt registers once, and a tool call ID executes at most once.
export function dotTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS managed_dot_reads (
    attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, boot TEXT NOT NULL, nonce TEXT NOT NULL,
    root TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, manifest TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS managed_dot_calls (
    attempt_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY (attempt_id, tool_call_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS managed_dot_rpc (
    id TEXT PRIMARY KEY, boot TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    expires INTEGER NOT NULL, request TEXT, answer TEXT
  ) STRICT`)
}
export const toolCallId = z.string().regex(/^[\w.:-]{1,128}$/)
export const dotRequest = z.strictObject({
  nonce: z.string().regex(/^[0-9a-f]{32}$/), toolCallId, name: z.enum(readTools),
  arguments: z.record(z.string(), z.unknown()), workerBytes: z.int().positive(),
})

// Shared by the SDK child and the router. Fails closed with one code and no detail.
// The time is read inside the read snapshot or the caller's write lock (see snapshotAt).
export function dotAuthority(db: DatabaseSync, runId: string, attemptId: string, nonce: string, boot: string,
                             clock: Clock, running: boolean) {
  const revoked = (): never => { throw new Error('dot_reads_revoked') }
  try {
    return snapshotAt(db, clock, now => authorityAt(db, runId, attemptId, nonce, boot, now, running, revoked))
  } catch { return revoked() }
}

function authorityAt(db: DatabaseSync, runId: string, attemptId: string, nonce: string, boot: string,
                     now: number, running: boolean, revoked: () => never) {
  const router = db.prepare('SELECT boot, heartbeat FROM router WHERE id=1').get()
  if (router?.boot !== boot || !(Number(router.heartbeat) > 0) || !hasTable(db, 'managed_dot_reads')) revoked()
  const reg = db.prepare('SELECT * FROM managed_dot_reads WHERE attempt_id=?').get(attemptId)
  if (!reg || reg.run_id !== runId || reg.boot !== boot || reg.nonce !== nonce || reg.closed !== 0) revoked()
  const b = requireLive(db, runId, attemptId, now)
  if (b.mode !== 'pi_bridge' || b.attempt_id !== attemptId || b.session_attempt !== attemptId ||
      b.exchange_connection !== null || b.exchange_agent !== null || b.exchange_dir !== null ||
      b.exchange_generation !== null || b.exchange_epoch !== null ||
      (running ? b.status !== 'running' : !['bound', 'running'].includes(b.status)) ||
      acceptanceLocked(db, runId) || readGrantStopStatus(db, b.connection, b.worker_agent, now)) revoked()
  // v1 grants only read: no writes, commands, policy roots or shared folder.
  const grant = checkPermission(db, b.connection, b.worker_agent, now, stopCount(db), true)
  if (!grant || grant.policyEpoch || grant.write || grant.commands !== 'none' || grant.programs.length ||
      grant.root !== reg!.root || String(grant.rootId.dev) !== reg!.dev || String(grant.rootId.ino) !== reg!.ino ||
      !managedWorkerCurrent(db, grant, now)) revoked()
  return { binding: b, grant: grant! }
}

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
      if (hasTable(db, 'managed_dot_reads') &&
          db.prepare('SELECT 1 FROM managed_dot_reads WHERE attempt_id=?').get(attempt)) throw Error('Inactive session')
      if (b.mode !== 'pi_bridge' || b.session_attempt !== attempt || b.status !== 'running' ||
          !b.exchange_connection || !b.exchange_agent ||
          readGrantStopStatus(db, b.exchange_connection, b.exchange_agent, time)) throw Error('Inactive session')
      const peer = checkPermission(db, b.exchange_connection, b.exchange_agent, time, stopCount(db), true)
      if (!peer || peer.root !== b.exchange_dir || 'legacy:' + peer.edition !== b.exchange_generation ||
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
  // One read for a registered model peer. The child projects the result. Only codes leave here.
  async function serveDot(row: Record<string, unknown>) {
    const id = String(row.id), run = String(row.run_id), attempt = String(row.attempt_id)
    let answer = 'null'
    try {
      const body = String(row.request)
      if (Buffer.byteLength(body) > requestBytes) return
      const { nonce, toolCallId: call, name: tool, arguments: args, workerBytes } = dotRequest.parse(JSON.parse(body))
      if (!schemas[tool].safeParse(args).success) return
      // Authority and the one-shot call ID commit together, before any worker sees the call.
      const b = transactionAt(db, now, time => {
        const { binding } = dotAuthority(db, run, attempt, nonce, boot, time, true)
        if (!db.prepare('INSERT OR IGNORE INTO managed_dot_calls VALUES (?,?,?)').run(attempt, call, time).changes)
          throw Error('Reused call')
        return binding
      })
      const result = await engine.call({ connection: b.connection, agent: b.worker_agent, tool, args,
        scope: hash(attempt), arrival: Date.now(), signal: stop.signal, answerBytes: workerBytes })
      if (stop.signal.aborted) return
      dotAuthority(db, run, attempt, nonce, boot, now, true)
      if (result.ok) answer = JSON.stringify({ ok: true, result: result.result })
      else {
        const { code, reason } = result.error
        answer = JSON.stringify({ ok: false, code: reason === 'cursor_expired' ? reason : reason === 'file_changed' ? 'changed' : code })
      }
    } catch { /* Answer null: the child stops reading. */ }
    finally {
      if (!stop.signal.aborted) db.prepare('UPDATE managed_dot_rpc SET answer=? WHERE id=? AND boot=?').run(answer, id, boot)
    }
  }
  // Match the router heartbeat while idle. Only a live, recently active
  // exchange needs a faster poll. No writes on an unused installation.
  let fastUntil = 0
  let timer = setTimeout(poll, 1000)
  function poll() {
    try {
      const time = Date.now()
      for (const [table, handle] of [['managed_pi_rpc', serve], ['managed_dot_rpc', serveDot]] as const) {
        if (!hasTable(db, table)) continue
        if (db.prepare(`SELECT 1 FROM ${table} WHERE expires<=? OR boot<>?`).get(time, boot))
          db.prepare(`DELETE FROM ${table} WHERE expires<=? OR boot<>?`).run(time, boot)
        // Claim with a compare-and-set, retaining the request only in memory.
        for (const row of db.prepare(`SELECT * FROM ${table} WHERE request IS NOT NULL AND boot=? LIMIT 8`).all(boot)) {
          fastUntil = time + 5000
          if (db.prepare(`UPDATE ${table} SET request=NULL WHERE id=? AND request IS NOT NULL`).run(row.id!).changes)
            void handle(row).catch(() => {})
        }
      }
    } catch { /* Retry the poll only. A claimed request is never replayed. */ }
    finally { if (!stop.signal.aborted) timer = setTimeout(poll, Date.now() < fastUntil ? 80 : 1000) }
  }
  return () => { clearTimeout(timer); stop.abort() }
}

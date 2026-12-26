// Relay side of the managed outbox. The PC host lists stored envelopes, sends each one
// unchanged to POST /device/v1/work-events and reports the server's answer back here.
// The issuer validates when it stores; this module validates again before anything
// leaves the PC, so a corrupted or foreign row stops the relay instead of being sent.
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { ensureManagedTables, hasTable, needsManagedTables } from './managed-schema.ts'
import { canonical, digest, parse, payloads, ref, reject, type HostKind } from './managed-records.ts'
import { transaction } from '../state.ts'

export const eventKinds = Object.keys(payloads) as HostKind[]
export type EventKind = HostKind

export const eventId = z.string().regex(/^evt_[A-Za-z0-9_-]{1,124}$/)
const seq = z.int().min(1)
const envelope = z.strictObject({
  v: z.literal(1), runId: ref, attemptId: ref, eventId, seq, kind: z.enum(eventKinds as [EventKind, ...EventKind[]]),
  payload: z.record(z.string(), z.unknown()),
})
export type HostEvent = { v: 1, runId: string, attemptId: string, eventId: string, seq: number, kind: EventKind,
  payload: Record<string, unknown> }

// True only for an envelope the server can accept as is: known kind, closed payload, 4096 bytes.
export function validHostEvent(value: unknown): value is HostEvent {
  const outer = envelope.safeParse(value)
  if (!outer.success) return false
  const { kind, payload } = outer.data
  if (!payloads[kind].safeParse(payload).success) return false
  try { return Buffer.byteLength(canonical(payload)) <= 4096 } catch { return false }
}

type Row = { id: number, run_id: string, attempt_id: string, seq: number, event_id: string, kind: string,
  payload_json: string, payload_sha256: string, acked_at: number | null, conflict: number, gap: number }

function toEvent(row: Row): HostEvent {
  let payload: unknown
  try { payload = JSON.parse(row.payload_json) } catch { reject('ledger_corrupt') }
  const event = { v: 1, runId: row.run_id, attemptId: row.attempt_id, eventId: row.event_id, seq: row.seq,
    kind: row.kind, payload }
  if (!validHostEvent(event) || canonical(payload) !== row.payload_json || digest(payload) !== row.payload_sha256)
    reject('ledger_corrupt')
  return event
}

// Per (run, attempt) stream. ackedThrough only counts ACKs contiguous from seq 1.
export function eventStream(db: DatabaseSync, runId: string, attemptId: string) {
  const issued = db.prepare('SELECT last_seq FROM managed_attempts WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
  // The first missing sequence or unacknowledged row ends the ACK prefix. Summarize in
  // SQLite so listing a single envelope never copies an attempt's entire history into JS.
  const summary = db.prepare(`SELECT count(*) AS stored, count(*) FILTER (WHERE acked_at IS NULL) AS unacked,
      coalesce(min(position-1) FILTER (WHERE seq<>position OR acked_at IS NULL), count(*)) AS acked,
      max(seq<>position) AS missing, max(conflict) AS conflict, max(gap) AS gap
    FROM (SELECT seq,acked_at,conflict,gap,row_number() OVER (ORDER BY seq) AS position
      FROM host_events_outbox WHERE run_id=? AND attempt_id=?)`).get(runId, attemptId)!
  const lastSeq = Number(issued?.last_seq ?? 0)
  const losses = hasTable(db, 'host_event_losses') ? db.prepare(`SELECT first_seq,last_seq,loss_id,discarded_at
      FROM host_event_losses WHERE run_id=? AND attempt_id=? ORDER BY first_seq`).all(runId, attemptId)
    .map(r => ({ firstSeq: Number(r.first_seq), lastSeq: Number(r.last_seq), lossId: String(r.loss_id),
      discardedAt: Number(r.discarded_at) })) : []
  return { runId, attemptId, lastSeq, ackedThrough: Number(summary.acked), unacked: Number(summary.unacked),
    ...(losses.length ? { historyIncomplete: true, losses } : {}),
    missing: lastSeq !== summary.stored || !!summary.missing, conflict: !!summary.conflict, gap: !!summary.gap }
}

const lossRange = { runId: ref, attemptId: ref, firstSeq: seq, lastSeq: seq, lossId: z.uuidv4() }
const discardInput = z.strictObject({ ...lossRange, confirmDiscard: z.literal(true),
  receipt: z.strictObject({ ...lossRange, historyIncomplete: z.literal(true) }) })

// Local owner CLI only. The owner supplies the receipt returned by Madang's
// work-record-loss for the reviewed range. This offline CLI does not contact Madang.
export function discardHostEvents(db: DatabaseSync, data: unknown, now: number) {
  const { receipt, confirmDiscard: _, ...range } = parse(discardInput, data)
  const { runId, attemptId, firstSeq, lastSeq, lossId } = range
  const json = canonical(receipt)
  if (firstSeq > lastSeq || json !== canonical({ ...range, historyIncomplete: true })) reject('loss_receipt_mismatch')
  if (!hasTable(db, 'managed_bindings')) reject('unknown_run')
  return transaction(db, () => {
    if (needsManagedTables(db)) ensureManagedTables(db)
    const old = db.prepare('SELECT receipt_json FROM host_event_losses WHERE loss_id=?').get(lossId)
    if (old && old.receipt_json !== json) reject('loss_receipt_mismatch')
    const result = { ok: true, status: 'discarded', ...receipt, replayed: !!old }
    if (old) return result
    if (!db.prepare(`SELECT 1 FROM managed_bindings b JOIN managed_attempts a ON a.run_id=b.run_id
        WHERE b.run_id=? AND a.attempt_id=? AND b.status IN ('completed','revoked')`).get(runId, attemptId))
      reject('closed_binding_required')
    if (db.prepare(`SELECT 1 FROM managed_acceptance WHERE run_id=? AND status IN ('pending','cancel_requested')`).get(runId))
      reject('acceptance_locked')
    if (db.prepare(`SELECT 1 FROM managed_approval_refs WHERE run_id=? AND attempt_id=? AND outcome IS NULL`)
        .get(runId, attemptId)) reject('pending_work_exists')
    // Only the complete unacknowledged tail can be retired. A late event,
    // concurrent ACK, hole or stale review requires a new owner decision.
    const stream = eventStream(db, runId, attemptId)
    const start = stream.losses?.at(-1)?.lastSeq ?? stream.ackedThrough
    const items = db.prepare(`SELECT seq,event_id,kind,payload_sha256 FROM host_events_outbox
      WHERE run_id=? AND attempt_id=? AND acked_at IS NULL ORDER BY seq`).all(runId, attemptId)
    if (firstSeq !== start + 1 || lastSeq !== stream.lastSeq || items.length !== lastSeq - firstSeq + 1 ||
        items.some((item, i) => item.seq !== firstSeq + i)) reject('loss_range_mismatch')
    db.prepare(`INSERT INTO host_event_losses
      (loss_id,run_id,attempt_id,first_seq,last_seq,receipt_json,events_digest,discarded_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(lossId, runId, attemptId, firstSeq, lastSeq, json, digest(items), now)
    if (db.prepare(`DELETE FROM host_events_outbox WHERE run_id=? AND attempt_id=? AND seq BETWEEN ? AND ?
        AND acked_at IS NULL`).run(runId, attemptId, firstSeq, lastSeq).changes !== items.length) reject('loss_range_mismatch')
    return result
  })
}

function attemptsOf(db: DatabaseSync, runId: string) {
  return db.prepare('SELECT attempt_id FROM managed_attempts WHERE run_id=? ORDER BY rowid').all(runId)
}
export function streamsOf(db: DatabaseSync, runId: string) {
  return attemptsOf(db, runId).map(row => eventStream(db, runId, String(row.attempt_id)))
}

const listFilter = z.strictObject({
  runId: ref.optional(), attemptId: ref.optional(), afterSeq: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(100).default(100),
}).refine(f => (f.attemptId === undefined || f.runId !== undefined) && (f.afterSeq === undefined || f.attemptId !== undefined))

// Read-only. Without afterSeq: unacknowledged envelopes in issue order, skipping any stream that
// needs reconciliation. With afterSeq: every stored envelope of one stream after that number,
// acknowledged or not, so the host can resend from the server's expectedSeq.
export function listHostEvents(db: DatabaseSync, filter: unknown) {
  const f = parse(listFilter, filter)
  if (!hasTable(db, 'host_events_outbox')) {
    if (f.runId) reject('unknown_run')
    return { ok: true, events: [], hasMore: false, streams: [] }
  }
  if (f.runId && !db.prepare('SELECT 1 FROM managed_bindings WHERE run_id=?').get(f.runId)) reject('unknown_run')
  if (f.attemptId && !db.prepare('SELECT 1 FROM managed_attempts WHERE run_id=? AND attempt_id=?').get(f.runId!, f.attemptId))
    reject('unknown_attempt')
  // Scan only identities: even all the rows of a blocked stream may precede a one-item page.
  const rows = db.prepare(`SELECT id,run_id,attempt_id FROM host_events_outbox
    WHERE (?1 IS NULL OR run_id=?1) AND (?2 IS NULL OR attempt_id=?2)
      AND (CASE WHEN ?3 IS NULL THEN acked_at IS NULL ELSE seq>?3 END)
    ORDER BY id`).iterate(f.runId ?? null, f.attemptId ?? null, f.afterSeq ?? null)
  const byId = db.prepare('SELECT * FROM host_events_outbox WHERE id=?')
  const streams = new Map<string, ReturnType<typeof eventStream>>()
  const stream = (runId: string, attemptId: string) => {
    const key = runId + '\0' + attemptId
    if (!streams.has(key)) streams.set(key, eventStream(db, runId, attemptId))
    return streams.get(key)!
  }
  const events: { event: HostEvent, acked: boolean, gap: boolean }[] = []
  let hasMore = false
  for (const record of rows) {
    const { id, run_id, attempt_id } = record as Pick<Row, 'id' | 'run_id' | 'attempt_id'>
    const s = stream(run_id, attempt_id)
    // A conflict or a hole stops that stream for manual comparison. Resending would not help.
    if (s.conflict || s.missing) continue
    if (events.length === f.limit) { hasMore = true; break }
    const row = byId.get(id) as Row
    events.push({ event: toEvent(row), acked: row.acked_at !== null, gap: !!row.gap })
  }
  if (f.runId) for (const row of attemptsOf(db, f.runId)) stream(f.runId, String(row.attempt_id))
  return { ok: true, events, hasMore, streams: [...streams.values()] }
}

// Common contract v1 section 3: the HTTP status and body the server may answer with.
const okBody = (status: string) => z.strictObject({ ok: z.literal(true), status: z.literal(status), eventId, seq })
const errorBody = (status: string, extra = {}) => z.object({ ok: z.literal(false), status: z.literal(status), ...extra })
const answers = z.union([
  z.strictObject({ httpStatus: z.literal(201), response: okBody('accepted') }),
  z.strictObject({ httpStatus: z.literal(200), response: z.union([okBody('duplicate'), okBody('stale_attempt')]) }),
  z.strictObject({ httpStatus: z.literal(409), response: errorBody('seq_gap', { expectedSeq: seq }) }),
  z.strictObject({ httpStatus: z.literal(409), response: errorBody('event_conflict') }),
  z.strictObject({ httpStatus: z.literal(400), response: errorBody('invalid_event') }),
  z.strictObject({ httpStatus: z.literal(403), response: errorBody('forbidden_relay') }),
  z.strictObject({ httpStatus: z.literal(404), response: errorBody('unknown_run') }),
  z.strictObject({ httpStatus: z.literal(429), response: errorBody('rate_limited') }),
  z.strictObject({ httpStatus: z.literal(503), response: errorBody('unavailable') }),
])
const ackInput = z.strictObject({ runId: ref, attemptId: ref, eventId, seq, httpStatus: z.int(), response: z.unknown() })

// One server answer for one sent envelope. Only an answer naming the same eventId and seq closes
// the envelope, and only when every earlier envelope of the stream is closed already.
export function ackHostEvent(db: DatabaseSync, data: unknown, now: number) {
  const input = parse(ackInput, data)
  const answer = answers.safeParse({ httpStatus: input.httpStatus, response: input.response })
  if (!answer.success) reject('invalid_response')
  const { response } = answer.data
  if (!hasTable(db, 'host_events_outbox')) reject('unknown_run')
  return transaction(db, () => {
    const row = db.prepare('SELECT id,seq,conflict,acked_at FROM host_events_outbox WHERE run_id=? AND attempt_id=? AND event_id=?')
      .get(input.runId, input.attemptId, input.eventId) as Pick<Row, 'id' | 'seq' | 'conflict' | 'acked_at'> | undefined
    if (!row || row.seq !== input.seq) reject('unknown_event')
    const base = { runId: input.runId, attemptId: input.attemptId, eventId: input.eventId, seq: input.seq }
    if (response.ok) {
      if (response.eventId !== input.eventId || response.seq !== input.seq) reject('response_mismatch')
      if (row.conflict) reject('event_conflict')
      const before = eventStream(db, input.runId, input.attemptId)
      if (before.missing) reject('event_gap')
      if (row.acked_at === null && before.ackedThrough !== row.seq - 1)
        return { ok: false, code: 'seq_not_contiguous', retryable: true, resendFromSeq: before.ackedThrough + 1, ...base }
      const already = row.acked_at !== null
      db.prepare('UPDATE host_events_outbox SET acked_at=coalesce(acked_at,?),gap=0 WHERE id=?').run(now, row.id)
      // The sequence was just checked for holes in this transaction. The first remaining
      // unacknowledged row therefore ends the prefix, even if later rows already have ACKs.
      const ackedThrough = already ? before.ackedThrough : Number(db.prepare(`SELECT coalesce(min(seq)-1, ?) AS through
        FROM host_events_outbox WHERE run_id=? AND attempt_id=? AND acked_at IS NULL`)
        .get(before.lastSeq, input.runId, input.attemptId)!.through)
      return { ok: true, status: 'acked', serverStatus: response.status, already, ...base, ackedThrough }
    }
    switch (response.status) {
      case 'seq_gap': {
        const expected = Number((response as Record<string, unknown>).expectedSeq)
        if (expected > input.seq) reject('invalid_response')
        const { ackedThrough } = eventStream(db, input.runId, input.attemptId)
        // The server lacks envelopes this PC already closed. Hold resume and acceptance until resent.
        if (expected <= ackedThrough) db.prepare(`UPDATE host_events_outbox SET gap=1
          WHERE run_id=? AND attempt_id=? AND seq>=? AND seq<=?`).run(input.runId, input.attemptId, expected, ackedThrough)
        return { ok: false, code: 'seq_gap', retryable: true, resendFromSeq: expected, ...base }
      }
      case 'event_conflict':
        db.prepare('UPDATE host_events_outbox SET conflict=1 WHERE id=?').run(row.id)
        return { ok: false, code: 'event_conflict', retryable: false, ...base }
      case 'rate_limited': case 'unavailable':
        return { ok: false, code: response.status, retryable: true, ...base }
      default:
        return { ok: false, code: response.status, retryable: false, ...base }
    }
  })
}

import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { requireWriter } from './managed-schema.ts'

export class ManagedError extends Error {}
export function reject(code: string): never { throw new ManagedError(code) }
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) reject('invalid_input')
  return result.data
}

// JSON primitives use ECMAScript encoding. Sort keys as UTF-16 strings, including numeric keys.
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' ||
      (typeof value === 'string' && value.isWellFormed()) ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value !== 'object') reject('invalid_input')
  return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => canonical(k) + ':' + canonical(v)).join(',') + '}'
}
export const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
export const ref = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const requestId = z.string().regex(/^[\w:.-]{1,160}$/)
export const hexDigest = z.string().regex(/^[a-f0-9]{64}$/)
const approvalRef = z.string().regex(/^[a-f0-9]{16}$/)
export const decisionReason = z.enum(['verification_scope_unsupported', 'ambiguous_scope',
  'external_prerequisite', 'missing_check_spec', 'policy_conflict'])
// Common contract v1 section 3: exactly these eight kinds, these fields and these values. Madang's PC
// host and server each check them again on their side.
export const payloads = {
  approval_requested: z.strictObject({ approvalRef, toolClass: z.enum(['file_write','file_read','command','job_cancel']),
    reason: z.enum(['command','outside','readonly','always']), expiresAt: z.int().nonnegative() }),
  approval_resolved: z.strictObject({ approvalRef, outcome: z.enum(['approved','denied','expired','cancelled']) }),
  decision_needed: z.strictObject({ reasonCode: decisionReason }),
  review_candidate: z.strictObject({ submissionId: ref, receiptId: ref, specHash: hexDigest, snapshotHash: hexDigest }),
  follow_up_recommended: z.strictObject({ reasonCode: z.enum(['verification_failed','evidence_missing','review_regressed','submission_mismatch']),
    remainingFollowUps: z.int().nonnegative() }),
  blocked: z.strictObject({ reasonCode: z.enum(['permission_denied','grant_revoked','verifier_unavailable','policy_refused',
    'approval_expired','generation_mismatch','prior_budget_unverified','prior_grant_not_drained','run_locked',
    'session_locked','private_dir_mismatch','exchange_not_drained','ledger_corrupt']), retryable: z.boolean() }),
  budget_exhausted: z.strictObject({ dimension: z.enum(['follow_ups','review','checks','deadline']),
    remaining: z.literal(0), effectiveDeadline: z.int().positive() }),
  execution_interrupted: z.strictObject({ reasonCode: z.enum(['aborted','deadline_reached','worker_lost','transport_error',
    'crash_recovered','grant_stopped']), uncertain: z.boolean() }),
}
export type HostKind = keyof typeof payloads
export type HostPayload<K extends HostKind> = z.infer<(typeof payloads)[K]>

export function appendHostEvent<K extends HostKind>(db: DatabaseSync, runId: string, attemptId: string,
    kind: K, payload: HostPayload<K>, now: number, once?: string) {
  requireWriter(db)
  if (!Object.hasOwn(payloads, kind) || !payloads[kind].safeParse(payload).success) reject('invalid_event')
  const json = canonical(payload)
  if (Buffer.byteLength(json) > 4096) reject('invalid_event')
  if (kind === 'approval_requested' || kind === 'approval_resolved') {
    const { approvalRef } = payload as HostPayload<'approval_requested'>
    once = approvalRef
    if (kind === 'approval_resolved' && !db.prepare(`SELECT 1 FROM host_events_outbox WHERE run_id=? AND attempt_id=?
      AND dedupe_key=?`).get(runId, attemptId, 'approval_requested:' + approvalRef)) reject('unknown_approval')
  }
  const key = once ? kind + ':' + once : null
  if (key) {
    const previous = db.prepare(`SELECT event_id,payload_json FROM host_events_outbox
      WHERE run_id=? AND attempt_id=? AND dedupe_key=?`).get(runId, attemptId, key)
    if (previous) {
      if (previous.payload_json !== json) reject('event_conflict')
      return String(previous.event_id)
    }
  }
  const row = db.prepare(`UPDATE managed_attempts SET last_seq=last_seq+1
    WHERE run_id=? AND attempt_id=? RETURNING last_seq`).get(runId, attemptId)
  if (!row) reject('stale_attempt')
  const eventId = 'evt_' + randomBytes(12).toString('hex')
  db.prepare(`INSERT INTO host_events_outbox
    (run_id,attempt_id,seq,event_id,kind,payload_json,payload_sha256,created_at,dedupe_key)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(runId, attemptId, row.last_seq!, eventId, kind, json, digest(payload), now, key)
  return eventId
}

export type ManagedStatus = 'bound' | 'running' | 'awaiting_approval' | 'awaiting_decision' | 'review_candidate' |
  'blocked' | 'interrupted' | 'uncertain' | 'completed' | 'revoked'
export type Binding = {
  run_id: string, parent_run_id: string | null, attempt_id: string, connection: string, worker_agent: string,
  generation: string, grant_digest: string, budget_digest: string, resume_epoch: number, verifier_epoch: number | null,
  mode: 'mcp' | 'pi_bridge', verify_mode: 'required' | 'optional' | 'none', status: ManagedStatus,
  verifier_connection: string | null, verifier_agent: string | null, verifier_generation: string | null,
  verifier_detached: number, verifier_ref: string | null, spec_hash: string | null, spec_ref: string | null, required_checks: string,
  trusted_verifiers: string, local_spec_digest: string | null, deadline: number, created_at: number, updated_at: number,
  session_dir_real: string | null, session_file: string | null, session_attempt: string | null,
  exchange_generation: string | null, exchange_epoch: number | null,
  exchange_connection: string | null, exchange_agent: string | null, exchange_dir: string | null
}
export const terminal = (b: Binding) => b.status === 'completed' || b.status === 'revoked'
export function bindingFor(db: DatabaseSync, runId: string) {
  return db.prepare('SELECT * FROM managed_bindings WHERE run_id=?').get(runId) as Binding | undefined
}
export function requireBinding(db: DatabaseSync, runId: string, attemptId: string) {
  const b = bindingFor(db, runId)
  if (!b) reject('unknown_run')
  if (b.attempt_id !== attemptId) reject('stale_attempt')
  return b
}


// The policy publisher owns approval_id -> approval_ref. Cleanup may only resolve
// references issued in the original attempt. Never delete a pending tracked row first.
export function expireManagedApprovals(db: DatabaseSync, now: number) {
  requireWriter(db)
  const pending = db.prepare(`SELECT r.* FROM managed_approval_refs r JOIN policy_approvals p ON p.id=r.approval_id
    WHERE r.outcome IS NULL AND p.state='pending' AND p.expires<=?`).all(now)
  for (const row of pending) {
    appendHostEvent(db, String(row.run_id), String(row.attempt_id), 'approval_resolved',
      { approvalRef: String(row.approval_ref), outcome: 'expired' }, now)
    db.prepare("UPDATE managed_approval_refs SET outcome='expired' WHERE approval_id=?").run(row.approval_id!)
  }
}

// Retire registrations that can never serve again, in the caller's transaction. Older versions left the
// rows, with their folder, when a connection was deleted. A crash leaves a row unclosed: it goes only once
// its run has ended for good and no session of it is still open. What stays unknown about such a run is
// kept in its budget, session record and events, never only here.
export function pruneDotReads(db: DatabaseSync, now: number) {
  const old = now - 30 * 86400000
  const ended = `(NOT EXISTS (SELECT 1 FROM managed_bindings b WHERE b.run_id=r.run_id) OR (r.created<? AND (r.closed=1 OR (
    EXISTS (SELECT 1 FROM managed_bindings b WHERE b.run_id=r.run_id AND b.status IN ('completed','revoked')) AND
    NOT EXISTS (SELECT 1 FROM managed_dot_sessions s WHERE s.run_id=r.run_id AND s.state='open')))))`
  db.prepare(`DELETE FROM managed_dot_calls WHERE attempt_id IN (SELECT attempt_id FROM managed_dot_reads r WHERE ${ended})`).run(old)
  db.prepare(`DELETE FROM managed_dot_reads AS r WHERE ${ended}`).run(old)
}

import type { DatabaseSync } from 'node:sqlite'
import { appendHostEvent, digest, reject, requestId, requireBinding, terminal, type Binding } from './managed-records.ts'
import { requireWriter } from './managed-schema.ts'

type Budget = {
  run_id: string, parent_run_id: string | null, generation: string, last_attempt_id: string,
  initial_follow_ups: number, initial_review_cap: number, initial_check_cap: number,
  initial_deadline: number, effective_deadline: number, scope_hash: string | null,
  follow_ups_used: number, reviews_used: number, checks_used: number, closed: number, uncertain: number
}

export function readBudget(db: DatabaseSync, b: Binding) {
  const row = db.prepare('SELECT * FROM managed_budgets WHERE run_id=?').get(b.run_id) as Budget | undefined
  if (!row || row.last_attempt_id !== b.attempt_id || row.generation !== b.generation ||
      row.parent_run_id !== b.parent_run_id || row.initial_deadline !== b.deadline ||
      !!row.closed !== terminal(b) || b.budget_digest !== digest([b.run_id, b.generation, b.deadline,
        row.initial_follow_ups, row.initial_review_cap, row.initial_check_cap])) reject('ledger_corrupt')
  const sums = db.prepare(`SELECT
    total(delta) FILTER (WHERE kind='follow_up') AS follow_ups,
    total(delta) FILTER (WHERE kind IN ('review','legacy_review_sync')) AS reviews,
    total(delta) FILTER (WHERE kind='check') AS checks FROM managed_budget_deductions WHERE run_id=?`).get(b.run_id)!
  if (sums.follow_ups !== row.follow_ups_used || sums.checks !== row.checks_used || sums.reviews !== row.reviews_used)
    reject('ledger_corrupt')
  return row
}

export function remaining(row: Budget) {
  return { followUps: row.initial_follow_ups - row.follow_ups_used, reviews: row.initial_review_cap - row.reviews_used,
    checks: row.initial_check_cap - row.checks_used }
}

export function tightenDeadline(db: DatabaseSync, b: Binding, deadline: number, now: number) {
  requireWriter(db)
  if (!Number.isSafeInteger(deadline) || deadline <= now) reject('budget_exhausted')
  db.prepare(`UPDATE managed_budgets SET effective_deadline=min(effective_deadline,?), updated_at=?
    WHERE run_id=? AND last_attempt_id=? AND closed=0`).run(deadline, now, b.run_id, b.attempt_id)
  return readBudget(db, b).effective_deadline
}

const columns = {
  follow_up: ['follow_ups_used', 'initial_follow_ups', 'follow_ups'],
  review: ['reviews_used', 'initial_review_cap', 'review'],
  legacy_review_sync: ['reviews_used', 'initial_review_cap', 'review'],
  check: ['checks_used', 'initial_check_cap', 'checks'],
} as const
type Deduction = {
  requestId: string, runId: string, attemptId: string, kind: keyof typeof columns, delta: 1, now: number,
  baseRevision?: string, inputSha256?: string
}
export function exhausted(db: DatabaseSync, b: Binding, dimension: 'follow_ups' | 'checks' | 'review' | 'deadline',
    deadline: number, now: number) {
  appendHostEvent(db, b.run_id, b.attempt_id, 'budget_exhausted',
    { dimension, remaining: 0, effectiveDeadline: deadline }, now, dimension + ':' + deadline)
}

// A verifier failure applies only to checks. A later block (for example,
// an expired approval) must not inherit permission from a past receipt.
export function verifierRetry(db: DatabaseSync, b: Binding) {
  return b.status === 'blocked' && !b.verifier_detached && !!db.prepare(`SELECT 1 FROM managed_checks c
    JOIN managed_bindings m USING(run_id,attempt_id)
    WHERE c.run_id=? AND c.attempt_id=? AND c.updated_at=m.updated_at
      AND c.status IN ('blocked','interrupted')
      AND (SELECT json_extract(payload_json,'$.reasonCode') FROM host_events_outbox e
        WHERE e.run_id=c.run_id AND e.attempt_id=c.attempt_id AND kind='blocked'
        ORDER BY seq DESC LIMIT 1)='verifier_unavailable'`).get(b.run_id,b.attempt_id)
}

// Caller owns the IMMEDIATE transaction and writes the prepared operation before committing.
// A duplicate never authorizes another execution, even after a lost response.
export function reserveDeduction(db: DatabaseSync, input: Deduction) {
  requireWriter(db)
  const { now, kind, runId, attemptId, delta, requestId: id } = input
  if (!requestId.safeParse(id).success || !Object.hasOwn(columns, kind)) reject('invalid_input')
  const sha = digest([runId, attemptId, kind, delta, input.baseRevision ?? null, input.inputSha256 ?? null])
  const prior = db.prepare('SELECT input_sha256 FROM managed_budget_deductions WHERE request_id=?').get(id)
  if (prior) return prior.input_sha256 === sha ? 'duplicate_receipt' : 'conflict'
  if (delta !== 1 || !Number.isSafeInteger(now)) reject('invalid_input')
  const b = requireBinding(db, runId, attemptId)
  const row = readBudget(db, b)
  const [used, cap, dimension] = columns[kind]
  if (row.closed || now >= row.effective_deadline || row[used] >= row[cap]) {
    exhausted(db, b, now >= row.effective_deadline ? 'deadline' : dimension, row.effective_deadline, now)
    return 'exhausted'
  }
  if (b.verifier_detached) reject('verifier_detached')
  if (row.uncertain || (!['bound','running','review_candidate'].includes(b.status) &&
      !(kind === 'check' && verifierRetry(db,b)))) reject('invalid_transition')
  if (db.prepare("SELECT 1 FROM managed_acceptance WHERE run_id=? AND status IN ('pending','cancel_requested')").get(runId))
    reject('acceptance_locked')
  if (db.prepare(`UPDATE managed_budgets SET ${used}=${used}+1,updated_at=?
      WHERE run_id=? AND last_attempt_id=? AND closed=0 AND effective_deadline>? AND ${used}<${cap}`)
    .run(now, runId, attemptId, now).changes !== 1) reject('ledger_corrupt')
  db.prepare(`INSERT INTO managed_budget_deductions
    (request_id,run_id,attempt_id,kind,delta,base_revision,input_sha256,created_at) VALUES (?,?,?,?,1,?,?,?)`)
    .run(id, runId, attemptId, kind, input.baseRevision ?? null, sha, now)
  return 'deducted'
}

export function reconcileLegacyReview(db: DatabaseSync, b: Binding, hasAnyReviewEntry: boolean, now: number) {
  if (!hasAnyReviewEntry || readBudget(db, b).reviews_used) return
  if (reserveDeduction(db, { requestId: 'legacy-review:' + b.run_id, runId: b.run_id, attemptId: b.attempt_id,
      kind: 'legacy_review_sync', delta: 1, now }) !== 'deducted') reject('ledger_corrupt')
}

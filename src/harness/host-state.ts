// Host-facing reads (state, registration) and the acceptance lock. Reads never write and
// never install the managed tables: a standalone home stays exactly as it was.
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { checkPermission } from '../grants.ts'
import { readGrantStopStatus } from '../core/grant-stop.ts'
import { readPolicy } from '../core/policy-store.ts'
import { stopCount, stopped, routerStatus, transaction, type Clock } from '../state.ts'
import { hasTable } from './managed-schema.ts'
import { bindingFor, hexDigest, ManagedError, parse, ref, reject, requireBinding, terminal,
  type Binding } from './managed-records.ts'
import { remaining } from './budget-ledger.ts'
import { activeBinding, confirmCancellationInTx, currentGeneration, hostVerifier, inspectBinding, lockAcceptanceInTx,
  managedWrite, pendingWork } from './managed-store.ts'
import { streamsOf } from './host-events.ts'

const count = z.int().nonnegative()
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable()
// The body of POST /device/v1/work-state without hostId, queryId and acceptanceProof, which the
// host adds. Unknown values stay null: the server must hold, never read them as 0 or false.
export const workStateSummary = z.strictObject({
  runId: ref, attemptId: ref, grantGenerationDigest: hexDigest, grantLive: nullable(z.boolean()),
  activeTaskCount: nullable(count), pendingApprovalCount: nullable(count), pendingCheckCount: nullable(count),
  exchangePending: nullable(z.boolean()),
  remaining: nullable(z.strictObject({ followUps: count, checks: count, reviews: z.int().min(0).max(1) })),
  deadlineAt: nullable(z.int().positive()), lastSeq: count,
})

type CheckRow = { request_id: string, logical_check_id: string, check_no: number, check_id: string, submission_id: string,
  status: string, check_op: string, build_op: string | null, receipt_id: string | null, verdict: string | null }

// Latest preparation per (submission, logical check) of one attempt, with its receipt if any.
function latestChecks(db: DatabaseSync, runId: string, attemptId: string, submissionId?: string | null) {
  return db.prepare(`SELECT c.request_id,c.logical_check_id,c.check_no,c.check_id,c.submission_id,c.status,c.check_op,
      c.build_op,r.receipt_id,r.verdict
    FROM managed_checks c LEFT JOIN verification_receipts r ON r.check_id=c.check_id
    WHERE c.run_id=?1 AND c.attempt_id=?2 AND (?3 IS NULL OR c.submission_id=?3)
      AND c.check_no=(SELECT max(check_no) FROM managed_checks m WHERE m.run_id=c.run_id AND m.attempt_id=c.attempt_id
        AND m.submission_id=c.submission_id AND m.logical_check_id=c.logical_check_id)
    ORDER BY c.submission_id, c.logical_check_id`).all(runId, attemptId, submissionId ?? null) as CheckRow[]
}

function acceptanceRows(db: DatabaseSync, runId: string) {
  return db.prepare('SELECT query_id,attempt_id,status,acceptance_id FROM managed_acceptance WHERE run_id=? ORDER BY rowid')
    .all(runId).map(row => ({ queryId: String(row.query_id), attemptId: String(row.attempt_id), status: String(row.status),
      acceptanceId: row.acceptance_id === null ? null : String(row.acceptance_id) }))
}

function stateOf(db: DatabaseSync, b: Binding, now: number) {
  let inspected: ReturnType<typeof inspectBinding> | undefined
  try { inspected = inspectBinding(db, b, now, true) } catch (error) {
    if (!(error instanceof ManagedError)) throw error
  }
  const work = pendingWork(db, b, now)
  const closed = terminal(b)
  const budget = inspected?.budget
  const events = streamsOf(db, b.run_id)
  const lastSeq = events.find(stream => stream.attemptId === b.attempt_id)?.lastSeq ?? 0
  const workState = parse(workStateSummary, {
    runId: b.run_id, attemptId: b.attempt_id, grantGenerationDigest: b.grant_digest,
    grantLive: inspected ? inspected.workerGrantLive && !closed && !stopped(db) : null,
    activeTaskCount: work.activeTaskCount, pendingApprovalCount: work.pendingApprovalCount,
    pendingCheckCount: work.pendingCheckCount, exchangePending: work.exchangePending,
    remaining: budget ? remaining(budget) : null, deadlineAt: budget?.effective_deadline ?? null, lastSeq,
  })
  const acceptance = acceptanceRows(db, b.run_id)
  const checks = latestChecks(db, b.run_id, b.attempt_id).map(c => ({
    submissionId: c.submission_id, checkId: c.logical_check_id, checkNo: c.check_no, status: c.status,
    receiptId: c.receipt_id, verdict: c.verdict, requestId: c.request_id, executionCheckId: c.check_id,
    checkOp: c.check_op, buildOp: c.build_op }))
  // Reasons a host must hold a resume or an acceptance. Empty does not prove that Dot has stopped.
  const hold = new Set<string>()
  if (closed) hold.add('run_closed')
  if (!inspected) hold.add('ledger_corrupt')
  else {
    if (inspected.needsReconcile) hold.add('reconcile_required')
    if (!workState.grantLive) hold.add('grant_not_live')
    if (!inspected.verifierLive || b.verifier_detached) hold.add('verifier_unavailable')
    if (budget!.uncertain) hold.add('execution_uncertain')
  }
  if (work.activeTaskCount === null) hold.add('tasks_unknown')
  else if (work.activeTaskCount) hold.add('tasks_active')
  if (work.pendingApprovalCount) hold.add('approvals_pending')
  if (work.pendingCheckCount) hold.add('checks_pending')
  if (work.verifierDrainPending) hold.add('verifier_not_drained')
  if (work.exchangePending) hold.add('exchange_pending')
  if (work.exchangeUncertain) hold.add('exchange_uncertain')
  if (events.some(s => s.conflict)) hold.add('event_conflict')
  if (events.some(s => s.gap || s.missing)) hold.add('event_gap')
  if (events.some(s => s.unacked)) hold.add('events_unacked')
  if (acceptance.some(a => a.status === 'pending' || a.status === 'cancel_requested')) hold.add('acceptance_locked')
  if (acceptance.some(a => a.status === 'accepted_unsettled')) hold.add('accepted_unsettled')
  return {
    runId: b.run_id, attemptId: b.attempt_id, status: b.status, mode: b.mode, verifyMode: b.verify_mode,
    parentRunId: b.parent_run_id, workState, holdReasons: [...hold],
    local: {
      generation: b.generation, generationMatches: inspected?.generationMatches ?? null,
      verifierLive: inspected?.verifierLive ?? null, verifierDetached: !!b.verifier_detached,
      grantStop: inspected?.grantStop ?? null, budgetUncertain: budget ? !!budget.uncertain : null,
      budgetClosed: budget ? !!budget.closed : null, exchangeUncertain: work.exchangeUncertain,
      routerLive: !!routerStatus(db, now)?.live, events, checks, acceptance,
      // Ilson observes local tools and receipts only, never a model run or its author.
      dotTerminationProved: false, sharedConnectionIdentityProved: false, sameOsUserBoundary: true,
    },
  }
}

// Read-only. One run, or every run that is open or still has something for the host to settle.
export function readHostState(db: DatabaseSync, runId: string | undefined, now: number) {
  if (runId !== undefined) parse(ref, runId)
  if (!hasTable(db, 'managed_bindings')) {
    if (runId !== undefined) reject('unknown_run')
    return { ok: true, runs: [] }
  }
  if (runId !== undefined) {
    const b = bindingFor(db, runId)
    if (!b) reject('unknown_run')
    return { ok: true, ...stateOf(db, b, now) }
  }
  const rows = db.prepare(`SELECT * FROM managed_bindings b WHERE status NOT IN ('completed','revoked')
    OR EXISTS(SELECT 1 FROM host_events_outbox o WHERE o.run_id=b.run_id AND (o.acked_at IS NULL OR o.conflict OR o.gap))
    OR EXISTS(SELECT 1 FROM managed_acceptance a WHERE a.run_id=b.run_id AND a.status IN ('pending','cancel_requested','accepted_unsettled'))
    ORDER BY rowid`).all() as Binding[]
  return { ok: true, runs: rows.map(b => stateOf(db, b, now)) }
}

// Read-only, for the owner's local registration of grantRef and verifier references.
// Connection ids leave Ilson only toward the local host, which keeps them in its own store.
export function readRegistration(db: DatabaseSync, now: number) {
  const workers: object[] = [], verifiers: object[] = []
  const rows = db.prepare(`SELECT g.connection,g.agent FROM grants g JOIN connections c ON c.id=g.connection
    WHERE c.activated AND NOT c.revoked AND NOT g.ended ORDER BY c.rowid, g.rowid`).all()
  const acted = stopCount(db), halted = stopped(db)
  for (const row of rows) {
    const connection = String(row.connection), agent = String(row.agent)
    const verifier = hostVerifier(db, connection)
    const policyMode = !!readPolicy(db, connection)
    const stop = readGrantStopStatus(db, connection, agent, now)
    const live = !halted && !stop && !!checkPermission(db, connection, agent, now, acted, true)
    const entry = { connection, agent, generation: currentGeneration(db, connection, agent), live,
      supported: !policyMode, reasonCode: policyMode ? 'policy_mode_unsupported' : null }
    if (verifier) verifiers.push(entry)
    else workers.push({ ...entry, boundRunId: activeBinding(db, connection, agent)?.run_id ?? null })
  }
  return { ok: true, workers, verifiers }
}

const lockInput = z.strictObject({
  queryId: ref, runId: ref, attemptId: ref, resultId: ref,
  submissionId: ref.nullable(), snapshotHash: hexDigest.nullable(), specHash: hexDigest.nullable(),
})
type Proof = { resultId: string, submissionId: string | null, snapshotHash: string | null, specHash: string | null,
  checks: { checkId: string, checkNo: number, receiptId: string }[], matched: boolean }

// purpose=accept. Builds the proof from Ilson's own latest receipts, then locks it in the same
// transaction, so matched=true is never sent for a proof that was not locked first.
// The lock survives restarts and is released only by the server's final accept or cancel.
export function lockAcceptance(db: DatabaseSync, data: unknown, clock: Clock) {
  const input = parse(lockInput, data)
  const { queryId, runId, attemptId } = input
  const target = { queryId, runId, attemptId }
  const base = { resultId: input.resultId, submissionId: input.submissionId, snapshotHash: input.snapshotHash,
    specHash: input.specHash }
  return managedWrite(db, clock, now => {
    const old = db.prepare('SELECT * FROM managed_acceptance WHERE query_id=?').get(queryId)
    if (old) {
      const stored = JSON.parse(String(old.proof_json)) as Proof
      if (old.run_id !== runId || old.attempt_id !== attemptId || stored.resultId !== base.resultId ||
          stored.submissionId !== base.submissionId || stored.snapshotHash !== base.snapshotHash ||
          stored.specHash !== base.specHash) reject('request_conflict')
      const status = String(old.status)
      // A late retry never revives a cancelled or cancelling query.
      const matched = status === 'pending' || status === 'completed'
      return { ok: true, ...target, status: status === 'pending' ? 'locked' : status, replayed: true,
        acceptanceId: old.acceptance_id ?? null, acceptanceProof: { ...stored, matched } }
    }
    let checks: Proof['checks'] = []
    db.exec('SAVEPOINT acceptance_lock')
    try {
      requireBinding(db, runId, attemptId)
      const latest = input.submissionId === null ? [] : latestChecks(db, runId, attemptId, input.submissionId)
      checks = latest.filter(c => c.receipt_id !== null)
        .map(c => ({ checkId: c.logical_check_id, checkNo: c.check_no, receiptId: c.receipt_id! }))
      if (checks.length !== latest.length) reject('checks_pending')
      const proof = { ...base, checks, matched: true }
      lockAcceptanceInTx(db, runId, attemptId, queryId, proof, now)
      db.exec('RELEASE acceptance_lock')
      return { ok: true, ...target, status: 'locked', replayed: false, acceptanceId: null, acceptanceProof: proof }
    } catch (error) {
      db.exec('ROLLBACK TO acceptance_lock; RELEASE acceptance_lock')
      if (!(error instanceof ManagedError)) throw error
      return { ok: true, ...target, status: 'unmatched', replayed: false, reasonCode: error.message, acceptanceId: null,
        acceptanceProof: { ...base, checks, matched: false } }
    }
  })
}

const cancelInput = z.strictObject({ queryId: ref, runId: ref, attemptId: ref })

// After the server's final cancellation only. Never reconciles first: releasing a lock must
// stay possible even when the ledger refuses every other managed write.
export function cancelAcceptance(db: DatabaseSync, data: unknown) {
  const { queryId, runId, attemptId } = parse(cancelInput, data)
  if (!hasTable(db, 'managed_acceptance')) reject('unknown_query')
  return transaction(db, () => {
    const row = db.prepare('SELECT run_id,attempt_id,status FROM managed_acceptance WHERE query_id=?').get(queryId)
    if (!row) reject('unknown_query')
    if (row.run_id !== runId || row.attempt_id !== attemptId) reject('request_conflict')
    if (row.status === 'completed' || row.status === 'accepted_unsettled') reject('acceptance_completed')
    const replayed = row.status === 'cancelled'
    confirmCancellationInTx(db, runId, attemptId, queryId)
    return { ok: true, queryId, runId, attemptId, status: 'cancelled', replayed,
      workState: { queryId, runId, attemptId, status: 'cancelled' } }
  })
}

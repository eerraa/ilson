import { existsSync } from 'node:fs'
import { lockFile } from './session-lock.ts'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { agentPattern, checkPermission, connectionPattern, grantEdition } from '../grants.ts'
import { readGrantStopStatus } from '../core/grant-stop.ts'
import { hostVerifier } from '../core/grant-life.ts'
import { readPolicy } from '../core/policy-store.ts'
import { hash, homePath, routerStatus, stopCount, stopped, transactionAt, type Clock } from '../state.ts'
import { ensureManagedTables, hasTable, needsManagedTables, requireWriter } from './managed-schema.ts'
import { appendHostEvent, bindingFor, canonical, decisionReason, digest, hexDigest, ManagedError, parse, ref,
  reject, requestId, requireBinding, terminal, type Binding, type ManagedStatus } from './managed-records.ts'
import { exhausted, readBudget, remaining, tightenDeadline } from './budget-ledger.ts'

export { ensureManagedTables, hasTable } from './managed-schema.ts'
export { hostVerifier } from '../core/grant-life.ts'
export { appendHostEvent, bindingFor, canonical, digest, ManagedError, reject, requireBinding,
  type Binding, type HostKind, type HostPayload } from './managed-records.ts'

const active = "status NOT IN ('revoked','completed')"
const connection = z.string().regex(connectionPattern)
const agent = z.string().regex(agentPattern)
const target = { requestId, runId: ref, attemptId: ref }
const prior = z.strictObject({
  attemptId: ref, decisionRef: ref, externalEffectsResolved: z.literal(true),
  authorityIsolated: z.literal(true), terminationConfirmed: z.boolean(),
})
const ordered = z.array(ref).refine(xs => xs.every((x, i) => !i || xs[i-1]! < x))
export const bindInput = z.strictObject({
  ...target, connection, workerAgent: agent, generation: z.string().min(1).max(128), grantRef: ref,
  mode: z.enum(['mcp','pi_bridge']), verifyMode: z.enum(['none','optional','required']),
  deadline: z.int().positive(), initialFollowUps: z.int().nonnegative(), initialReviewCap: z.int().min(0).max(1),
  initialCheckCap: z.int().nonnegative(), parentRunId: ref.nullish(), parentRelation: z.enum(['replacement','root']).nullish(),
  prior: prior.optional(), verifierConnection: connection.nullish(), verifierAgent: agent.nullish(),
  verifierGeneration: z.string().min(1).max(128).nullish(), verifierRef: ref.nullish(),
  specHash: hexDigest.nullish(), specRef: ref.nullish(), localSpecDigest: hexDigest.nullish(),
  requiredCheckIds: ordered.default([]), trustedVerifierRefs: ordered.default([]),
})
export const resumeInput = z.strictObject({
  requestId, runId: ref, expectedAttemptId: ref, newAttemptId: ref, decisionRef: ref,
  reason: z.enum(['interruption_cleared','explicit_uncertain_resume','decision_resolved','follow_up_approved']),
  explicitAck: z.boolean(), deadline: z.int().positive().optional(), prior,
})
export const decisionInput = z.strictObject({ ...target, reasonCode: decisionReason })
const proofSchema = z.strictObject({
  resultId: ref, submissionId: ref.nullable(), snapshotHash: hexDigest.nullable(), specHash: hexDigest.nullable(),
  checks: z.array(z.strictObject({ checkId: ref, checkNo: z.int().positive(), receiptId: ref })), matched: z.literal(true),
})
export const unbindInput = z.discriminatedUnion('status', [
  z.strictObject({ ...target, status: z.literal('revoked'), acceptanceId: z.null().optional() }),
  z.strictObject({ ...target, status: z.literal('completed'), acceptanceId: ref, queryId: ref, acceptanceProof: proofSchema }),
])

export function currentGeneration(db: DatabaseSync, connection: string, agent: string) {
  const policy = readPolicy(db, connection)
  return policy ? 'policy:' + policy.epoch : 'legacy:' + grantEdition(db, connection, agent)
}
export const epoch = (db: DatabaseSync, connection: string) =>
  Number(db.prepare('SELECT value FROM numbers WHERE name=?').get('resume:' + connection)?.value ?? 0)
export function activeBinding(db: DatabaseSync, connection: string, agent: string) {
  if (!hasTable(db, 'managed_bindings')) return
  return db.prepare(`SELECT * FROM managed_bindings WHERE connection=? AND worker_agent=? AND ${active}`)
    .get(connection, agent) as Binding | undefined
}

function inspectGrant(db: DatabaseSync, id: string, agent: string, generation: string, now: number, readOnly: boolean) {
  const generationMatches = generation === currentGeneration(db, id, agent) && !generation.startsWith('policy:')
  const stop = readGrantStopStatus(db, id, agent, now)
  const grant = generationMatches && !stop ? checkPermission(db, id, agent, now, stopCount(db), readOnly, true) : undefined
  return { generationMatches, stop, grant }
}

export function inspectBinding(db: DatabaseSync, b: Binding, now: number, readOnly = true) {
  const worker = inspectGrant(db, b.connection, b.worker_agent, b.generation, now, readOnly)
  const generationMatches = worker.generationMatches && b.resume_epoch === epoch(db, b.connection)
  const workerGrantLive = !!worker.grant && generationMatches && !hostVerifier(db, b.connection)
  const verifierLive = b.verify_mode === 'none' || !!(b.verifier_connection && b.verifier_agent && b.verifier_generation &&
    !b.verifier_detached && b.verifier_epoch === epoch(db, b.verifier_connection) && hostVerifier(db, b.verifier_connection) &&
    inspectGrant(db, b.verifier_connection, b.verifier_agent, b.verifier_generation, now, readOnly).grant)
  const budget = readBudget(db, b)
  return { workerGrantLive, generationMatches, verifierLive, grantStop: worker.stop, budget,
    needsReconcile: !terminal(b) && (!workerGrantLive || (!verifierLive && !b.verifier_detached) ||
      now >= budget.effective_deadline && b.status !== 'blocked') }
}

type Transition = { now: number, attemptId: string, internal?: boolean, detach?: boolean, newAttemptId?: string }
export function transitionManagedBinding(db: DatabaseSync, runId: string, status: ManagedStatus, opts: Transition) {
  requireWriter(db)
  const b = requireBinding(db, runId, opts.attemptId)
  if (terminal(b) && status !== b.status) reject('run_permanently_closed')
  if ((b.verifier_detached || opts.detach) && status !== 'revoked' && !(terminal(b) && status === b.status)) {
    if (!opts.internal) reject('verifier_detached')
    status = 'blocked'
  }
  if (opts.detach || status === 'revoked') {
    db.prepare("UPDATE managed_acceptance SET status='cancel_requested' WHERE run_id=? AND status='pending'").run(runId)
    interruptChecks(db, b, opts.now)
  }
  if (opts.newAttemptId && status !== 'bound') reject('invalid_transition')
  const detach = opts.detach ? 'verifier_connection=NULL,verifier_agent=NULL,verifier_detached=1,' : ''
  if (db.prepare(`UPDATE managed_bindings SET ${detach} status=?,attempt_id=?,updated_at=?
      WHERE run_id=? AND attempt_id=?`).run(status, opts.newAttemptId ?? b.attempt_id, opts.now, runId, opts.attemptId).changes !== 1)
    reject('stale_attempt')
  if (status === 'revoked' || status === 'completed' || opts.newAttemptId) {
    const update = opts.newAttemptId ? 'last_attempt_id=?,uncertain=0' : 'closed=1'
    if (db.prepare(`UPDATE managed_budgets SET ${update},updated_at=? WHERE run_id=? AND last_attempt_id=?`)
      .run(...(opts.newAttemptId ? [opts.newAttemptId] : []), opts.now, runId, opts.attemptId).changes !== 1) reject('ledger_corrupt')
  }
}

// Dispatch records the job only after the engine replies. Even 'prepared'
// can mean a process started but the IPC response never came back.
function interruptChecks(db: DatabaseSync, b: Binding, now: number) {
  const changed = db.prepare(`UPDATE managed_checks SET status='interrupted',updated_at=?
    WHERE run_id=? AND attempt_id=? AND status IN ('prepared','running')`).run(now, b.run_id, b.attempt_id)
  if (!changed.changes) return
  db.prepare('UPDATE managed_budgets SET uncertain=1,updated_at=? WHERE run_id=?').run(now, b.run_id)
  appendHostEvent(db, b.run_id, b.attempt_id, 'execution_interrupted',
    { reasonCode: 'grant_stopped', uncertain: true }, now, 'grant_stopped:true')
}

function detach(db: DatabaseSync, b: Binding, now: number) {
  if (!terminal(b)) appendHostEvent(db, b.run_id, b.attempt_id, 'blocked',
    { reasonCode: 'verifier_unavailable', retryable: false }, now, 'verifier_unavailable')
  transitionManagedBinding(db, b.run_id, terminal(b) ? b.status : 'blocked',
    { now, attemptId: b.attempt_id, internal: true, detach: true })
}
export function detachVerifierInTx(db: DatabaseSync, id: string, now: number) {
  for (const b of db.prepare('SELECT * FROM managed_bindings WHERE verifier_connection=?').all(id) as Binding[]) detach(db, b, now)
}

export function recordExecutionUncertain(db: DatabaseSync, runId: string, attemptId: string,
    reasonCode: 'aborted' | 'worker_lost' | 'transport_error' | 'deadline_reached' | 'crash_recovered' | 'grant_stopped', now: number) {
  requireWriter(db)
  const b = requireBinding(db, runId, attemptId)
  db.prepare('UPDATE managed_budgets SET uncertain=1,updated_at=? WHERE run_id=?').run(now, runId)
  db.prepare("UPDATE managed_acceptance SET status='cancel_requested' WHERE run_id=? AND status='pending'").run(runId)
  if (!terminal(b)) transitionManagedBinding(db, runId, 'uncertain', { now, attemptId, internal: true })
  appendHostEvent(db, runId, attemptId, 'execution_interrupted', { reasonCode, uncertain: true }, now, reasonCode + ':true')
}

function reconcileOne(db: DatabaseSync, b: Binding, now: number) {
  const { workerGrantLive, generationMatches, verifierLive, grantStop, budget } = inspectBinding(db, b, now, false)
  const { run_id: run, attempt_id: attemptId } = b
  if (now >= budget.effective_deadline) {
    exhausted(db, b, 'deadline', budget.effective_deadline, now)
    db.prepare("UPDATE managed_acceptance SET status='cancel_requested' WHERE run_id=? AND status='pending'").run(run)
  }
  if (!workerGrantLive) {
    if (grantStop) {
      if (grantStop.uncertain || budget.uncertain || db.prepare(`SELECT 1 FROM managed_checks
          WHERE run_id=? AND status IN ('prepared','running')`).get(run))
        recordExecutionUncertain(db, run, attemptId, 'grant_stopped', now)
      else appendHostEvent(db, run, attemptId, 'execution_interrupted', { reasonCode: 'grant_stopped', uncertain: false }, now)
    } else {
      appendHostEvent(db, run, attemptId, 'blocked', {
        reasonCode: generationMatches ? 'grant_revoked' : 'generation_mismatch', retryable: false }, now)
    }
    transitionManagedBinding(db, run, 'revoked', { now, attemptId, internal: true })
  } else if (!verifierLive && !b.verifier_detached) detach(db, b, now)
  else if (now >= budget.effective_deadline && b.status !== 'blocked')
    transitionManagedBinding(db, run, 'blocked', { now, attemptId, internal: true })
  else if (b.status === 'awaiting_approval' && !db.prepare(`SELECT 1 FROM managed_approval_refs
      WHERE run_id=? AND attempt_id=? AND outcome IS NULL`).get(run, attemptId)) {
    transitionManagedBinding(db, run, 'blocked', { now, attemptId, internal: true })
    appendHostEvent(db, run, attemptId, 'blocked', { reasonCode: 'approval_expired', retryable: true }, now)
  }
}

function reconcileRun(db: DatabaseSync, b: Binding, now: number) {
  db.exec('SAVEPOINT reconcile_run')
  try {
    if (!terminal(b)) reconcileOne(db, b, now)
    // Older writers could leave reservations behind on a revoked or detached run.
    if (b.status === 'revoked' || b.verifier_detached) interruptChecks(db, b, now)
    if (b.status === 'revoked' && readGrantStopStatus(db, b.connection, b.worker_agent, now)?.uncertain &&
        db.prepare('SELECT 1 FROM managed_budgets WHERE run_id=? AND uncertain=0').get(b.run_id))
      recordExecutionUncertain(db, b.run_id, b.attempt_id, 'grant_stopped', now)
    db.exec('RELEASE reconcile_run')
  } catch (error) {
    db.exec('ROLLBACK TO reconcile_run; RELEASE reconcile_run')
    // Keep a damaged ledger fenced. One bad run must not roll back owner
    // revocations or the reconciliation of unrelated runs.
    if (!(error instanceof ManagedError) && (Number((error as { errcode?: number }).errcode) & 255) !== 19) throw error
    db.prepare("UPDATE managed_acceptance SET status='cancel_requested' WHERE run_id=? AND status='pending'").run(b.run_id)
  }
}

export function reconcileManagedBindings(db: DatabaseSync, now: number) {
  if (!hasTable(db, 'managed_bindings')) return
  requireWriter(db)
  const lateStop = hasTable(db, 'grant_stops') ? `OR EXISTS (
    SELECT 1 FROM grant_stops s JOIN managed_budgets l ON l.run_id=b.run_id
    WHERE s.connection=b.connection AND s.agent=b.worker_agent AND s.uncertain=1 AND l.uncertain=0)` : ''
  const rows = db.prepare(`SELECT * FROM managed_bindings b WHERE ${active} OR (status='revoked' AND (
    EXISTS (SELECT 1 FROM managed_checks c WHERE c.run_id=b.run_id AND c.status IN ('prepared','running'))
    ${lateStop}))`).all() as Binding[]
  for (const b of rows) reconcileRun(db, b, now)
}

// Rejecting a stale command must not resurrect a grant retired during reconciliation.
// Call with a bare connection or from an existing synchronous BEGIN IMMEDIATE writer.
// The time is read once the write lock is held; reconciliation and the action share it.
export function managedWrite<T>(db: DatabaseSync, clock: Clock, action: (now: number) => T): T {
  const run = (now: number) => {
    if (needsManagedTables(db)) ensureManagedTables(db)
    reconcileManagedBindings(db, now)
    db.exec('SAVEPOINT managed_command')
    try {
      const value = action(now)
      db.exec('RELEASE managed_command')
      return { value }
    } catch (error) {
      db.exec('ROLLBACK TO managed_command; RELEASE managed_command')
      if (error instanceof ManagedError) return { error }
      throw error
    }
  }
  const outcome = transactionAt(db, clock, run)
  if (outcome.error) throw outcome.error
  return outcome.value as T
}

type Command = 'managed-bind' | 'managed-resume' | 'managed-unbind' | 'managed-decision' | 'verify-prepare' | 'verify-finalize'
type CommandTarget = { requestId: string, runId: string, attemptId?: string, expectedAttemptId?: string }
export function managedCommand<T extends object>(db: DatabaseSync, command: Command, input: CommandTarget,
    clock: Clock, action: (now: number) => T) {
  return managedWrite(db, clock, now => {
    const attemptId = parse(ref, input.attemptId ?? input.expectedAttemptId)
    parse(ref, input.runId)
    parse(requestId, input.requestId)
    const sha = digest(input)
    const old = db.prepare('SELECT * FROM managed_command_receipts WHERE request_id=?').get(input.requestId)
    if (old) {
      if (old.command !== command || old.input_sha256 !== sha) reject('request_conflict')
      const receipt = JSON.parse(String(old.response_json))
      if (command === 'verify-prepare' && receipt.verifierConnectionKey) {
        const verifier = bindingFor(db, input.runId)?.verifier_connection
        receipt.verifierConnection = verifier && hash(verifier).slice(0, 12) === receipt.verifierConnectionKey ? verifier : null
        delete receipt.verifierConnectionKey
      }
      return { ...receipt as T, replayed: true, executionAllowed: false }
    }
    if (isRetired(db, 'request', input.requestId)) reject('request_conflict')
    const response = action(now)
    if ('ok' in response && response.ok === false) return { ...response, replayed: false, executionAllowed: false }
    // A verifier UUID cannot survive deletion in another connection's command receipts.
    const receipt = { ...response } as Record<string, unknown>
    if (command === 'verify-prepare' && typeof receipt.verifierConnection === 'string') {
      receipt.verifierConnectionKey = hash(receipt.verifierConnection).slice(0, 12)
      delete receipt.verifierConnection
    }
    db.prepare(`INSERT INTO managed_command_receipts
      (request_id,command,run_id,attempt_id,input_sha256,response_json,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(input.requestId, command, input.runId, attemptId, sha, canonical(receipt), now)
    return { ...response, replayed: false }
  })
}

export function requireLive(db: DatabaseSync, runId: string, attemptId: string, now: number) {
  const b = requireBinding(db, runId, attemptId)
  if (terminal(b)) reject('run_permanently_closed')
  if (b.verifier_detached) reject('verifier_detached')
  const state = inspectBinding(db, b, now)
  if (!state.workerGrantLive || !state.verifierLive || stopped(db)) reject('grant_not_live')
  if (now >= state.budget.effective_deadline) reject('budget_exhausted')
  return b
}
function isRetired(db: DatabaseSync, kind: string, id: string) {
  return !!db.prepare('SELECT 1 FROM managed_retired_ids WHERE digest=?').get(digest([kind, id]))
}
function newAttempt(db: DatabaseSync, run: string, attempt: string, evidence?: z.infer<typeof prior>) {
  if (isRetired(db, 'attempt', attempt) || db.prepare('SELECT 1 FROM managed_attempts WHERE attempt_id=?').get(attempt))
    reject('attempt_conflict')
  db.prepare('INSERT INTO managed_attempts(attempt_id,run_id,prior_json) VALUES (?,?,?)')
    .run(attempt, run, evidence ? canonical(evidence) : null)
}

export function acceptanceLocked(db: DatabaseSync, run: string) {
  return !!db.prepare("SELECT 1 FROM managed_acceptance WHERE run_id=? AND status IN ('pending','cancel_requested')").get(run)
}

// A closed reservation is not a drain acknowledgement. The verifier can have
// a live job before the next task-monitor heartbeat, even after detachment.
// Preserve only the verifier key on the check, never a deleted connection UUID.
function verifierDrainPending(db: DatabaseSync, b: Binding, now: number) {
  const interrupted = db.prepare(`SELECT DISTINCT verifier_connection_key,verifier_agent FROM managed_checks c
    WHERE run_id=? AND status='interrupted' AND NOT EXISTS (
      SELECT 1 FROM verification_receipts r WHERE r.check_id=c.check_id)`).all(b.run_id)
  if (!interrupted.length) return false
  const connections = db.prepare('SELECT id FROM connections').all()
  const cleanup = hasTable(db, 'connection_cleanup') ? db.prepare('SELECT id FROM connection_cleanup').all() : []
  return interrupted.some(c => {
    const same = (row: { id?: unknown }) => hash(String(row.id)).slice(0, 12) === c.verifier_connection_key
    if (cleanup.some(same)) return true
    return connections.filter(same).some(row => {
      const stop = readGrantStopStatus(db, String(row.id), String(c.verifier_agent), now)
      return !stop?.ended || !stop.drained
    })
  })
}

export function pendingWork(db: DatabaseSync, b: Binding, now: number) {
  const router = routerStatus(db, now)
  const synced = router?.live && hasTable(db, 'manager_epoch') && hasTable(db, 'manager_tasks') &&
    db.prepare('SELECT generation FROM manager_epoch WHERE id=1').get()?.generation === hash(router.boot)
  const tasks = synced ? db.prepare(`SELECT count(*) n FROM (
    SELECT coalesce(monitor_key,id) FROM managed_activity WHERE run_id=?
    UNION SELECT key FROM manager_tasks WHERE connection=? AND (agent=? OR agent='—') AND ended IS NULL
    UNION SELECT key FROM manager_tasks t WHERE ended IS NULL AND EXISTS (
      SELECT 1 FROM managed_checks c WHERE c.run_id=? AND c.status IN ('prepared','running','interrupted')
        AND c.verifier_connection_key=t.connection AND (c.verifier_agent=t.agent OR t.agent='—'))
  )`).get(b.run_id, hash(b.connection).slice(0, 12), b.worker_agent, b.run_id)! : null
  const tracked = db.prepare(`SELECT count(*) n FROM managed_approval_refs
    WHERE run_id=? AND attempt_id=? AND outcome IS NULL`).get(b.run_id, b.attempt_id)!
  const approvals = hasTable(db, 'policy_approvals') ? db.prepare(`SELECT count(*) n FROM policy_approvals
    WHERE connection=? AND state='pending' AND expires>?`).get(b.connection, now) : undefined
  const checks = db.prepare(`SELECT count(*) n FROM managed_checks WHERE run_id=? AND status IN ('prepared','running')`).get(b.run_id)!
  const exchange = b.exchange_connection && b.exchange_agent ?
    readGrantStopStatus(db, b.exchange_connection, b.exchange_agent, now) : null
  // A dot session has no exchange grant. Its record and the run lock show the live session.
  const dot = hasTable(db, 'managed_dot_sessions') ? db.prepare(`SELECT
    max(state='open') open, count(*) n FROM managed_dot_sessions WHERE run_id=?`).get(b.run_id)! : undefined
  const dotPending = !!dot && (!!dot.open || (Number(dot.n) > 0 && existsSync(lockFile(homePath(), b.run_id))))
  return {
    activeTaskCount: tasks ? Number(tasks.n) : null,
    pendingApprovalCount: Math.max(Number(approvals?.n ?? 0), Number(tracked.n)), pendingCheckCount: Number(checks.n),
    exchangePending: dotPending || !!b.exchange_connection && (!(exchange?.ended && exchange.drained) ||
      existsSync(lockFile(homePath(), b.run_id))),
    exchangeUncertain: !!exchange?.uncertain,
    verifierDrainPending: verifierDrainPending(db, b, now),
  }
}
function requireIdle(db: DatabaseSync, b: Binding, now: number) {
  const state = pendingWork(db, b, now)
  if (state.exchangePending) reject('exchange_not_drained')
  if (state.verifierDrainPending) reject('prior_grant_not_drained')
  if (state.activeTaskCount !== 0 || state.pendingApprovalCount || state.pendingCheckCount) reject('pending_work_exists')
  if (db.prepare(`SELECT 1 FROM managed_attempts a WHERE run_id=? AND
    (last_seq<>(SELECT count(*) FROM host_events_outbox o WHERE o.attempt_id=a.attempt_id)
    OR EXISTS(SELECT 1 FROM host_events_outbox o WHERE o.attempt_id=a.attempt_id AND (conflict OR gap OR acked_at IS NULL)))`)
    .get(b.run_id)) reject('event_reconciliation_required')
  return state
}
function summary(db: DatabaseSync, runId: string, attemptId: string, status: string) {
  const b = requireBinding(db, runId, attemptId)
  const budget = readBudget(db, b)
  const left = remaining(budget)
  return { ok: true, runId, attemptId, status, grantGenerationDigest: b.grant_digest,
    effectiveDeadline: budget.effective_deadline, remainingFollowUps: left.followUps,
    remainingReviews: left.reviews, remainingChecks: left.checks }
}

function checkParent(db: DatabaseSync, input: z.infer<typeof bindInput>, now: number) {
  if (!input.parentRunId) {
    if (input.parentRelation === 'replacement' || input.prior) reject('invalid_input')
    return
  }
  if (input.parentRelation !== 'replacement') reject('unsupported_relation')
  if (db.prepare('SELECT 1 FROM managed_bindings WHERE parent_run_id=?').get(input.parentRunId) ||
      isRetired(db, 'replaced', input.parentRunId)) reject('replacement_already_claimed')
  const b = bindingFor(db, input.parentRunId)
  if (!b || b.status !== 'revoked' || (b.connection === input.connection && b.worker_agent === input.workerAgent) ||
      db.prepare("SELECT 1 FROM managed_acceptance WHERE run_id=? AND status='accepted_unsettled'").get(b.run_id))
    reject('prior_budget_unverified')
  const stop = readGrantStopStatus(db, b.connection, b.worker_agent, now)
  if (!stop?.ended || !stop.drained) reject('prior_grant_not_drained')
  if (!input.prior?.terminationConfirmed || input.prior.attemptId !== b.attempt_id) reject('prior_state_uncertain')
  if (acceptanceLocked(db, b.run_id)) reject('acceptance_locked')
  requireIdle(db, b, now)
  let budget
  try { budget = readBudget(db, b) } catch { reject('prior_budget_unverified') }
  const left = remaining(budget)
  if (left.followUps < input.initialFollowUps || left.checks < input.initialCheckCap ||
      left.reviews < input.initialReviewCap || budget.effective_deadline < input.deadline) reject('exceeds_parent_budget')
}

export function bindManagedRun(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const input = parse(bindInput, data)
  const { runId, attemptId, connection: id, workerAgent, generation, verifierConnection: vid,
    verifierAgent, verifierGeneration, specRef, localSpecDigest, requiredCheckIds, trustedVerifierRefs } = input
  return managedCommand(db, 'managed-bind', input, clock, now => {
    if (bindingFor(db, runId) || isRetired(db, 'run', runId)) reject('run_conflict')
    if (generation.startsWith('policy:') || readPolicy(db, id) || verifierGeneration?.startsWith('policy:') ||
        (vid && readPolicy(db, vid))) reject('policy_mode_unsupported')
    checkParent(db, input, now)
    if (stopped(db)) reject('grant_not_live')
    if (input.deadline <= now) reject('budget_exhausted')
    if (activeBinding(db, id, workerAgent)) reject('active_worker_already_bound')
    const worker = inspectGrant(db, id, workerAgent, generation, now, false)
    if (!worker.generationMatches) reject('generation_mismatch')
    if (!worker.grant || hostVerifier(db, id)) reject('grant_not_live')
    if (input.verifyMode !== 'none') {
      if (id === vid) reject('same_worker_verifier_connection')
      if (!vid || !verifierAgent || !verifierGeneration || !hostVerifier(db, vid)) reject('verifier_connection_not_host_only')
      if (!inspectGrant(db, vid, verifierAgent, verifierGeneration, now, false).grant) reject('verifier_grant_inactive')
      if (!specRef || !localSpecDigest || !input.verifierRef || !trustedVerifierRefs.includes(input.verifierRef) ||
          (input.verifyMode === 'required') !== !!requiredCheckIds.length ||
          requiredCheckIds.length > input.initialCheckCap) reject('empty_check_spec')
      if (input.specHash !== digest({ v: 1, specRef, localSpecDigest, requiredCheckIds, trustedVerifierRefs }))
        reject('spec_hash_mismatch')
    } else if (vid || verifierAgent || verifierGeneration || input.verifierRef || input.specHash || specRef ||
        localSpecDigest || requiredCheckIds.length || trustedVerifierRefs.length) reject('invalid_input')
    db.prepare(`INSERT INTO managed_bindings
      (run_id,attempt_id,parent_run_id,parent_relation,connection,worker_agent,generation,grant_digest,resume_epoch,
       mode,verify_mode,verifier_connection,verifier_agent,verifier_generation,verifier_epoch,verifier_ref,spec_ref,
       spec_hash,local_spec_digest,required_checks,trusted_verifiers,deadline,status,created_at,updated_at,budget_digest)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'bound',?,?,?)`)
      .run(runId, attemptId, input.parentRunId ?? null, input.parentRunId ? 'replacement' : null,
        id, workerAgent, generation, digest({ grantRef: input.grantRef, grantGeneration: generation }), epoch(db, id),
        input.mode, input.verifyMode, vid ?? null, verifierAgent ?? null, verifierGeneration ?? null, vid ? epoch(db, vid) : null,
        input.verifierRef ?? null, specRef ?? null, input.specHash ?? null, localSpecDigest ?? null,
        canonical(requiredCheckIds), canonical(trustedVerifierRefs), input.deadline, now, now,
        digest([runId, generation, input.deadline, input.initialFollowUps, input.initialReviewCap, input.initialCheckCap]))
    newAttempt(db, runId, attemptId, input.prior)
    db.prepare(`INSERT INTO managed_budgets
      (run_id,parent_run_id,generation,initial_follow_ups,initial_review_cap,initial_check_cap,
       initial_deadline,effective_deadline,last_attempt_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(runId, input.parentRunId ?? null, generation, input.initialFollowUps, input.initialReviewCap,
        input.initialCheckCap, input.deadline, input.deadline, attemptId, now, now)
    return summary(db, runId, attemptId, 'bound')
  })
}

export function resumeManagedRun(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const input = parse(resumeInput, data)
  const { runId, expectedAttemptId, newAttemptId, decisionRef, reason, explicitAck, prior } = input
  return managedCommand(db, 'managed-resume', input, clock, now => {
    const current = bindingFor(db, runId)
    if (!current) reject('unknown_run')
    if (current.attempt_id !== expectedAttemptId || prior.attemptId !== expectedAttemptId) reject('attempt_cas_mismatch')
    const b = requireLive(db, runId, expectedAttemptId, now)
    if (acceptanceLocked(db, runId)) reject('acceptance_locked')
    if (prior.decisionRef !== decisionRef || explicitAck !== (reason === 'explicit_uncertain_resume') ||
        db.prepare('SELECT 1 FROM managed_resume_requests WHERE decision_ref=?').get(decisionRef)) reject('invalid_decision')
    const state = requireIdle(db, b, now)
    const budget = readBudget(db, b)
    if ((budget.uncertain || state.exchangeUncertain || !prior.terminationConfirmed) && !explicitAck)
      reject('explicit_resume_required')
    if (!prior.terminationConfirmed && b.mode === 'mcp') reject('prior_state_uncertain')
    if (reason === 'follow_up_approved' && !remaining(budget).followUps) reject('budget_exhausted')
    // The host can resolve a console question or confirm an interruption
    // without Ilson having observed a local decision or worker failure.
    const hostOnly = ['bound','running','review_candidate'].includes(b.status)
    if (reason === 'decision_resolved' && !hostOnly && b.status !== 'awaiting_decision' ||
        reason === 'interruption_cleared' && !hostOnly && !['interrupted','blocked'].includes(b.status) ||
        reason === 'follow_up_approved' && !['running','review_candidate','blocked'].includes(b.status) ||
        b.status === 'awaiting_approval') reject('invalid_transition')
    newAttempt(db, runId, newAttemptId, prior)
    tightenDeadline(db, b, input.deadline ?? budget.effective_deadline, now)
    db.prepare(`INSERT INTO managed_resume_requests
      (request_id,run_id,expected_attempt_id,new_attempt_id,decision_ref,reason,explicit_ack,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(input.requestId, runId, expectedAttemptId, newAttemptId, decisionRef, reason, +explicitAck, now)
    transitionManagedBinding(db, runId, 'bound', { now, attemptId: expectedAttemptId, newAttemptId })
    return summary(db, runId, newAttemptId, 'resumed')
  })
}

export function reportManagedDecision(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const input = parse(decisionInput, data)
  const { runId, attemptId, reasonCode } = input
  return managedCommand(db, 'managed-decision', input, clock, now => {
    const b = requireLive(db, runId, attemptId, now)
    if (!['bound','running','blocked'].includes(b.status) || acceptanceLocked(db, runId)) reject('invalid_transition')
    transitionManagedBinding(db, runId, 'awaiting_decision', { now, attemptId })
    const emittedEventId = appendHostEvent(db, runId, attemptId, 'decision_needed', { reasonCode }, now)
    return { ok: true, runId, attemptId, status: 'awaiting_decision', emittedEventId }
  })
}


// The trusted host rechecks the current result/copy before locking. Compare the complete
// latest receipt set again here and on settlement, including started optional checks.
function matchProof(db: DatabaseSync, b: Binding, proof: z.infer<typeof proofSchema>) {
  if (b.spec_hash !== proof.specHash || !!proof.submissionId !== !!proof.snapshotHash ||
      (b.verify_mode === 'required' && !proof.submissionId)) reject('stale_submission')
  const ids = new Set<string>(JSON.parse(b.required_checks))
  const latest = db.prepare(`SELECT c.*,r.verdict,r.coverage_json,r.receipt_id,
      json_extract(p.response_json,'$.resultId') AS result_id,
      r.submission_root_digest AS receipt_digest,r.check_spec_hash AS receipt_spec
    FROM managed_checks c LEFT JOIN managed_command_receipts p ON p.request_id=c.request_id
      AND p.command='verify-prepare' AND p.run_id=c.run_id AND p.attempt_id=c.attempt_id
    LEFT JOIN verification_receipts r ON r.check_id=c.check_id AND r.run_id=c.run_id
      AND r.attempt_id=c.attempt_id AND r.submission_id=c.submission_id AND r.verifier_connection_key=c.verifier_connection_key
      AND r.verifier_agent=c.verifier_agent AND r.check_op=c.check_op AND r.check_fingerprint=c.expected_check_fingerprint
      AND r.check_job IS c.check_job AND r.build_job IS c.build_job AND r.build_op IS c.build_op
      AND r.build_fingerprint IS c.expected_build_fingerprint
    WHERE c.run_id=? AND c.attempt_id=? AND c.submission_id IS ?
      AND c.check_no=(SELECT max(check_no) FROM managed_checks m WHERE m.run_id=c.run_id AND m.attempt_id=c.attempt_id
        AND m.submission_id=c.submission_id AND m.logical_check_id=c.logical_check_id)`)
    .all(b.run_id, b.attempt_id, proof.submissionId)
  if (latest.length !== proof.checks.length || new Set(proof.checks.map(c => c.checkId)).size !== proof.checks.length)
    reject('receipt_mismatch')
  for (const check of latest) {
    const required = ids.delete(String(check.logical_check_id))
    if (check.result_id !== proof.resultId || !b.verifier_connection || hash(b.verifier_connection).slice(0, 12) !== check.verifier_connection_key ||
        check.verifier_agent !== b.verifier_agent || check.verifier_ref !== b.verifier_ref ||
        check.verifier_generation !== b.verifier_generation || check.submission_root_digest !== proof.snapshotHash ||
        check.receipt_digest !== proof.snapshotHash || check.check_spec_hash !== b.spec_hash || check.receipt_spec !== b.spec_hash ||
        check.status !== check.verdict || !proof.checks.some(item => item.checkId === check.logical_check_id &&
          item.checkNo === check.check_no && item.receiptId === check.receipt_id) ||
        required && (check.verdict !== 'passed' || JSON.parse(String(check.coverage_json)).requiredCovered !== true))
      reject('receipt_mismatch')
  }
  if (ids.size) reject('receipt_mismatch')
}

function readyForAcceptance(db: DatabaseSync, runId: string, attemptId: string, now: number) {
  const b = requireLive(db, runId, attemptId, now)
  if (!['bound','running','review_candidate'].includes(b.status) || readBudget(db, b).uncertain ||
      requireIdle(db, b, now).exchangeUncertain) reject('invalid_transition')
  return b
}
export function lockAcceptanceInTx(db: DatabaseSync, runId: string, attemptId: string,
    queryId: string, proof: unknown, now: number) {
  requireWriter(db)
  parse(ref, queryId)
  const b = readyForAcceptance(db, runId, attemptId, now)
  const evidence = parse(proofSchema, proof)
  matchProof(db, b, evidence)
  const json = canonical(evidence)
  const old = db.prepare('SELECT * FROM managed_acceptance WHERE query_id=?').get(queryId)
  if (old) {
    if (old.status !== 'pending' || old.proof_json !== json || old.run_id !== runId || old.attempt_id !== attemptId)
      reject('request_conflict')
    return
  }
  if (acceptanceLocked(db, runId)) reject('acceptance_locked')
  db.prepare(`INSERT INTO managed_acceptance(query_id,run_id,attempt_id,proof_json,status)
    VALUES (?,?,?,?,'pending')`).run(queryId, runId, attemptId, json)
}
export function confirmCancellationInTx(db: DatabaseSync, runId: string, attemptId: string, queryId: string) {
  requireWriter(db)
  if (!db.prepare(`UPDATE managed_acceptance SET status='cancelled'
    WHERE run_id=? AND attempt_id=? AND query_id=? AND status IN ('pending','cancel_requested','cancelled')`)
    .run(runId, attemptId, queryId).changes)
    reject('invalid_decision')
}

export class SettlementIncomplete extends ManagedError {}

export function unbindManagedRun(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const input = parse(unbindInput, data)
  const { runId, attemptId, status } = input
  const result = managedCommand(db, 'managed-unbind', input, clock, now => {
    const b = requireBinding(db, runId, attemptId)
    if (input.status === 'completed') {
      if (b.status === 'completed') reject('run_permanently_closed')
      const lock = db.prepare(`SELECT status FROM managed_acceptance WHERE run_id=? AND attempt_id=? AND query_id=?
        AND proof_json=? AND status IN ('pending','cancel_requested') AND acceptance_id IS NULL`)
        .get(runId, attemptId, input.queryId, canonical(input.acceptanceProof))
      if (!lock || db.prepare('SELECT 1 FROM managed_acceptance WHERE acceptance_id=?').get(input.acceptanceId))
        reject('invalid_decision')
      // The trusted host has compared the server decision with its journal.
      // Never replace that evidence with the current (possibly detached) state.
      let failure: string | undefined
      try {
        readyForAcceptance(db, runId, attemptId, now)
        matchProof(db, b, input.acceptanceProof)
        if (lock.status !== 'pending') reject('invalid_decision')
      } catch (error) {
        if (!(error instanceof ManagedError)) throw error
        failure = error.message
      }
      db.prepare('UPDATE managed_acceptance SET status=?,acceptance_id=? WHERE query_id=?')
        .run(failure ? 'accepted_unsettled' : 'completed', input.acceptanceId, input.queryId)
      if (failure) {
        if (!terminal(b)) transitionManagedBinding(db, runId, 'revoked', { now, attemptId })
        return { status: 'accepted_unsettled' as const, code: failure, queryId: input.queryId, runId, attemptId }
      }
    } else if (b.status === 'completed') reject('run_permanently_closed')
    if (!terminal(b)) transitionManagedBinding(db, runId, status, { now, attemptId })
    return { ok: true, runId, attemptId, status }
  })
  // Commit the decision and deduplication receipt before reporting failure.
  // Even exact retries must never generate a successful completion ACK.
  if (result.status === 'accepted_unsettled') throw new SettlementIncomplete(result.code)
  return result
}

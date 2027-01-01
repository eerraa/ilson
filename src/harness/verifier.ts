import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Agents } from '../core/agents.ts'
import { readBudget, remaining, reserveDeduction, verifierRetry } from './budget-ledger.ts'
import { appendHostEvent, canonical, digest, hexDigest, parse, ref, reject, requestId, type Binding } from './managed-records.ts'
import { acceptanceLocked, managedCommand, managedWrite, requireLive, transitionManagedBinding } from './managed-store.ts'
import { hash, type Clock, type config } from '../state.ts'
import { loadAndVerifySubmissionCopy, logicalPath } from './verifier-copy.ts'
import { verifierConfig, type VerifierRequest } from './verifier-host.ts'
import { checksSchema, evaluate, executionArgs, fingerprint, operation, readOperation, withJournal,
  type Reservation } from './verifier-journal.ts'

export { initHostVerifier, inspectHostVerifier, resolveVerifierJournalPath } from './verifier-host.ts'
export { hostVerifierRequest, runHostVerifier, queryHostVerifier } from './verifier-ipc.ts'
export { localSpecDigest } from './verifier-journal.ts'
export { loadAndVerifySubmissionCopy, snapshotHash } from './verifier-copy.ts'

const target = { requestId, runId: ref, attemptId: ref, submissionId: ref, resultId: ref.optional(),
  submissionManifestPath: z.string().min(1), specHash: hexDigest.optional(), snapshotHash: hexDigest.optional() }
const prepare = z.strictObject({ ...target, checkId: ref, checks: checksSchema })
const finalize = z.strictObject({ ...target, executionCheckId: ref, checkId: ref.optional(),
  verifierUnavailable: z.boolean().optional(), checkJob: z.uuid().optional(), buildJob: z.uuid().optional() })

function context(db: DatabaseSync, input: { runId: string, attemptId: string, specHash?: string }, now: number,
    settings?: ReturnType<typeof config>) {
  const b = requireLive(db, input.runId, input.attemptId, now)
  if (acceptanceLocked(db, b.run_id)) reject('acceptance_locked')
  const retry = verifierRetry(db,b)
  if ((!retry && !['bound','running','review_candidate'].includes(b.status)) || readBudget(db,b).uncertain) reject('invalid_transition')
  if (!b.verifier_connection || !b.verifier_agent || !b.verifier_ref || !b.spec_hash ||
      b.verify_mode === 'none' || (input.specHash && input.specHash !== b.spec_hash)) reject('spec_hash_mismatch')
  const cfg = verifierConfig(db, b.verifier_connection, b.verifier_agent, now, settings)
  const worker = db.prepare('SELECT root FROM grants WHERE connection=? AND agent=?').get(b.connection, b.worker_agent)
  if (!worker) reject('grant_not_live')
  return { b, cfg, roots: [String(worker.root), cfg.root] }
}

function reservation(db: DatabaseSync, b: Binding, id: string) {
  const c = db.prepare('SELECT * FROM managed_checks WHERE run_id=? AND attempt_id=? AND check_id=?')
    .get(b.run_id, b.attempt_id, id) as Reservation | undefined
  if (!c) reject('unknown_check')
  if (!['prepared','running'].includes(c.status)) reject('check_already_finalized')
  if (c.check_spec_hash !== b.spec_hash || c.verifier_ref !== b.verifier_ref || c.verifier_agent !== b.verifier_agent ||
      c.verifier_generation !== b.verifier_generation || c.verifier_connection_key !== hash(b.verifier_connection!).slice(0,12))
    reject('generation_mismatch')
  return c
}

export function prepareManagedCheck(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const input = parse(prepare, data)
  const { requestId, runId, attemptId, submissionId, checkId, checks } = input
  const result = managedCommand(db, 'verify-prepare', input, clock, now => {
    const { b, cfg, roots } = context(db, input, now)
    const spec = checks.find(item => item.checkId === checkId)
    const requiredCheckIds: string[] = JSON.parse(b.required_checks)
    const trustedVerifierRefs: string[] = JSON.parse(b.trusted_verifiers)
    const localSpecDigest = digest(checks)
    if (!spec || localSpecDigest !== b.local_spec_digest || !trustedVerifierRefs.includes(b.verifier_ref!) ||
        requiredCheckIds.some(id => !checks.some(s => s.checkId === id)) ||
        digest({ v: 1, specRef: b.spec_ref, requiredCheckIds, trustedVerifierRefs, localSpecDigest }) !== b.spec_hash)
      reject('spec_hash_mismatch')
    const { check, build } = spec
    if (!check.track.length || (build && (!build.track.length || !build.produces.length ||
        !build.produces.every(p => check.track.includes(p)) ||
        (build.artifacts && canonical(build.artifacts) !== canonical(build.produces))))) reject('invalid_check_spec')
    const copy = loadAndVerifySubmissionCopy(input.submissionManifestPath, input, roots, b.created_at, now)
    const { resultId, snapshotHash } = copy
    for (const p of [...(build?.track ?? []), ...check.track.filter(p => !build?.produces.includes(p))])
      if (!copy.files.has(logicalPath(p))) reject('submission_mismatch')
    const previous = db.prepare(`SELECT
        count(*) FILTER (WHERE c.submission_root_digest<>? OR json_extract(r.response_json,'$.resultId') IS NOT ?) AS mismatch,
        max(c.check_no) FILTER (WHERE c.logical_check_id=?) AS last_no,
        count(*) FILTER (WHERE c.logical_check_id=? AND c.status IN ('prepared','running')) AS pending
      FROM managed_checks c LEFT JOIN managed_command_receipts r ON r.request_id=c.request_id
      WHERE c.run_id=? AND c.attempt_id=? AND c.submission_id=?`)
      .get(snapshotHash,resultId,checkId,checkId,runId,attemptId,submissionId)!
    if (previous.mismatch) reject('submission_mismatch')
    const checkNo = 1 + Number(previous.last_no ?? 0)
    const executionCheckId = randomUUID()
    const checkArgs = executionArgs(check, 'verify-' + executionCheckId)
    const buildArgs = build && executionArgs(build, 'build-' + executionCheckId)
    const expectedCheckFingerprint = fingerprint(cfg,checkArgs)
    const expectedBuildFingerprint = buildArgs && fingerprint(cfg,buildArgs)
    const journal = withJournal(cfg, undefined, (_, pathHash, identity) => ({ pathHash, identity }))
    const deduction = reserveDeduction(db, { requestId, runId, attemptId, kind: 'check', delta: 1, now, inputSha256: digest(input) })
    if (deduction === 'exhausted') return { ok: false as const, code: 'budget_exhausted', executionAllowed: false }
    if (deduction !== 'deducted') reject('request_conflict')
    if (previous.pending) reject('active_check_exists')
    db.prepare(`INSERT INTO managed_checks (request_id,run_id,attempt_id,submission_id,submission_root_digest,check_spec_hash,
      logical_check_id,check_no,check_id,verifier_connection_key,verifier_agent,verifier_generation,verifier_ref,
      journal_path_sha256,journal_identity,check_args_json,build_args_json,check_op,build_op,
      expected_check_fingerprint,expected_build_fingerprint,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)`)
      .run(requestId,runId,attemptId,submissionId,snapshotHash,b.spec_hash,checkId,checkNo,executionCheckId,
        hash(cfg.connection).slice(0,12),cfg.agent,b.verifier_generation,b.verifier_ref,journal.pathHash,journal.identity,
        canonical(checkArgs),buildArgs && canonical(buildArgs),checkArgs.op,buildArgs?.op ?? null,
        expectedCheckFingerprint,expectedBuildFingerprint,now,now)
    return { ok: true as const, status: 'prepared', executionAllowed: true, runId, attemptId, resultId, submissionId,
      snapshotHash, specHash: b.spec_hash, checkId, checkNo, executionCheckId, checkOp: checkArgs.op,
      buildOp: buildArgs?.op ?? null, expectedCheckFingerprint, expectedBuildFingerprint,
      verifierConnection: cfg.connection, verifierAgent: cfg.agent, verifierGeneration: b.verifier_generation }
  })
  return result.replayed && result.ok ? { ...result, status: 'duplicate_receipt', executionAllowed: false } : result
}

// The pipe carries only a reservation reference. No inbound argv, op, job,
// cancellation selector, or grant override is forwarded to the engine.
export async function dispatchVerifier(db: DatabaseSync, engine: Agents, settings: ReturnType<typeof config>,
    request: VerifierRequest, signal: AbortSignal, clock: () => number) {
  const { executionCheckId, stage, tool, verifierConnection: connection, verifierAgent: agent } = request
  const authorize = (returnedJob?: string) => managedWrite(db, clock, now => {
    const { b, cfg } = context(db, request, now, settings)
    if (cfg.connection !== connection || cfg.agent !== agent) reject('verifier_unauthorized')
    const c = reservation(db, b, executionCheckId)
    const op = operation(cfg,c,stage)
    return withJournal(cfg, c, journal => {
      if (stage === 'check' && c.build_op) {
        const build = readOperation(journal, operation(cfg,c,'build'))
        if (build?.outcome?.status !== 'exited' || build.outcome.code !== 0) reject('build_missing_or_stale')
      }
      const row = readOperation(journal, op)
      if (returnedJob) {
        if (!row || row.row.job !== returnedJob) reject('verifier_job_mismatch')
        const column = stage === 'check' ? 'check_job' : 'build_job'
        db.prepare(`UPDATE managed_checks SET ${column}=?,status='running',updated_at=? WHERE check_id=?`)
          .run(returnedJob,now,executionCheckId)
      } else if (tool === 'pc_job' && !row) reject('verifier_journal_op_missing')
      return tool === 'pc_job' ? { op: op.args.op, waitSeconds: 0 } : op.args
    })
  })
  const args = authorize()
  const answer = await engine.call({ connection, agent, tool, args, signal, arrival: Date.now() })
  if (signal.aborted) reject('verifier_unavailable')
  if (!answer.ok) return { ok: false as const, code: answer.error.code }
  const { job, status, code } = answer.result
  if (typeof job !== 'string' || typeof status !== 'string') reject('verifier_unavailable')
  authorize(job)
  return { ok: true as const, job, status, ...(typeof code === 'number' && { code }) }
}

export function finalizeManagedCheck(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const input = parse(finalize, data)
  const { runId, attemptId, submissionId, executionCheckId } = input
  return managedCommand(db, 'verify-finalize', input, clock, now => {
    const { b, cfg, roots } = context(db, input, now)
    const c = reservation(db,b,executionCheckId)
    if (submissionId !== c.submission_id || (input.checkId && input.checkId !== c.logical_check_id)) reject('submission_mismatch')
    const copy = loadAndVerifySubmissionCopy(input.submissionManifestPath, input, roots, b.created_at, now)
    const { resultId, snapshotHash } = copy
    const receipt = db.prepare(`SELECT json_extract(response_json,'$.resultId') result_id FROM managed_command_receipts
      WHERE request_id=? AND command='verify-prepare'`).get(c.request_id)
    if (receipt?.result_id !== resultId || copy.snapshotHash !== c.submission_root_digest) reject('submission_mismatch')
    const facts = withJournal(cfg,c,journal => evaluate(cfg,copy,c,journal,input))
    const { verdict, coverage, revision, checkJob, buildJob } = facts
    const receiptId = digest({ runId, attemptId, resultId, submissionId, snapshotHash, executionCheckId,
      checkId: c.logical_check_id, checkNo: c.check_no, verifierRef: c.verifier_ref, verifierGeneration: c.verifier_generation,
      specHash: c.check_spec_hash, ...facts })
    db.prepare(`INSERT INTO verification_receipts (receipt_id,check_id,run_id,attempt_id,submission_id,submission_root_digest,
      verifier_connection_key,verifier_agent,check_spec_hash,check_op,check_job,check_fingerprint,build_op,build_job,
      build_fingerprint,revision,verdict,coverage_json,verified_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(receiptId,c.check_id,runId,attemptId,submissionId,snapshotHash,c.verifier_connection_key,c.verifier_agent,
        c.check_spec_hash,c.check_op,checkJob,c.expected_check_fingerprint,c.build_op,buildJob,c.expected_build_fingerprint,
        revision,verdict,canonical(coverage),now)
    db.prepare('UPDATE managed_checks SET status=?,check_job=?,build_job=?,updated_at=? WHERE check_id=?')
      .run(verdict,checkJob,buildJob,now,c.check_id)
    let emittedEventId
    const opts = { now, attemptId }
    if (verdict === 'passed') {
      transitionManagedBinding(db,runId,'review_candidate',opts)
      emittedEventId = appendHostEvent(db,runId,attemptId,'review_candidate',
        { submissionId, receiptId, specHash: c.check_spec_hash, snapshotHash },now)
    } else if (verdict === 'awaiting_decision') {
      transitionManagedBinding(db,runId,'awaiting_decision',opts)
      emittedEventId = appendHostEvent(db,runId,attemptId,'decision_needed',{ reasonCode: 'verification_scope_unsupported' },now)
    } else if (verdict === 'blocked' || verdict === 'interrupted') {
      // A stopped verifier does not establish anything about the worker.
      // The receipt retains the precise cause and consumes its original check.
      transitionManagedBinding(db,runId,'blocked',opts)
      emittedEventId = appendHostEvent(db,runId,attemptId,'blocked',{ reasonCode: 'verifier_unavailable', retryable: true },now)
    } else {
      transitionManagedBinding(db,runId,'running',opts)
      emittedEventId = appendHostEvent(db,runId,attemptId,'follow_up_recommended',
        { reasonCode: verdict === 'failed' ? 'verification_failed' : 'evidence_missing',
          remainingFollowUps: remaining(readBudget(db,b)).followUps },now)
    }
    const complete = verdict === 'passed' || verdict === 'failed'
    const verification = { runId, attemptId, submissionId, snapshotHash, receiptId, verifierRef: c.verifier_ref,
      specHash: c.check_spec_hash, checkId: c.logical_check_id, checkNo: c.check_no, revision,
      verdict: complete ? verdict : 'incomplete', reasonCode: complete ? null : verdict,
      coverage: { requiredCovered: coverage.requiredCovered, outOfScopeCount: coverage.outOfScopeCount } }
    return { ok: true, ...verification, resultId, executionCheckId, coverage, verdict, emittedEventId, verification }
  })
}

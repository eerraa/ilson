import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, hash, sweep, transaction } from '../../src/state.ts'
import { authorizeOnce } from '../../src/core/policy-approvals.ts'
import { rotateGrant } from '../../src/core/grant-life.ts'
import { manageConnection } from '../../src/connection-management.ts'
import { appendHostEvent, bindManagedRun, bindingFor, digest, hasTable, inspectBinding, lockAcceptanceInTx,
  managedCommand, managedWrite, pendingWork, reconcileManagedBindings, reportManagedDecision, resumeManagedRun,
  transitionManagedBinding, unbindManagedRun } from '../../src/harness/managed-store.ts'
import { readBudget, remaining, reserveDeduction } from '../../src/harness/budget-ledger.ts'
import { cancelAcceptance } from '../../src/harness/host-state.ts'
import { ackHostEvent, eventKinds, listHostEvents } from '../../src/harness/host-events.ts'
import { openIlsonTask } from '../../src/pi-task.ts'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { acquireManagedLock, lockFile } from '../../src/harness/session-lock.ts'
import { startRouter } from '../../src/router.ts'
import { engine, long, read, until } from './fixture.ts'

async function setup(t: TestContext) {
  t.after(() => db?.close())
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const worker = await c.add('worker')
  const db = openDatabase()
  const bind = { connection: c.connection, workerAgent: 'worker', generation: 'grant:0', grantRef: 'g',
    mode: 'mcp', verifyMode: 'none', deadline: Date.now() + 90000, initialFollowUps: 1, initialReviewCap: 1,
    initialCheckCap: 1, runId: 'r', attemptId: 'a', requestId: 'bind' }
  const prior = { attemptId: 'a', decisionRef: 'd', externalEffectsResolved: true, authorityIsolated: true, terminationConfirmed: true }
  const resume = { runId: 'r', expectedAttemptId: 'a', newAttemptId: 'b', requestId: 'resume', reason: 'decision_resolved',
    explicitAck: false, decisionRef: 'd', prior }
  const decision = { runId: 'r', attemptId: 'a', requestId: 'decision', reasonCode: 'ambiguous_scope' }
  const revoke = { runId: 'r', attemptId: 'a', requestId: 'revoke', status: 'revoked' }
  const row = () => bindingFor(db, 'r')!
  const budget = () => readBudget(db, row())
  const ack = () => db.exec('UPDATE host_events_outbox SET acked_at=1')
  const tick = () => transaction(db, () => reconcileManagedBindings(db, Date.now()))
  const stop = (agent = 'worker') => f.list('grant-stop', c.connection, agent, '--wait-ms', '5000')
  return { f, c, worker, db, bind, resume, decision, revoke, row, budget, ack, tick, stop }
}

test('standalone home is lazy, managed admission binds live authority and a single command receipt', async t => {
  const { db, worker, bind, row, decision, resume, revoke, ack } = await setup(t)
  await worker.ok('pc_read', read)
  assert.equal(hasTable(db, 'managed_bindings'), false)
  for (const parentRelation of ['child','fork','branch']) assert.throws(() =>
    bindManagedRun(db, { ...bind, parentRelation, parentRunId: 'parent' }), /invalid_input/)
  assert.throws(() => bindManagedRun(db, { ...bind, generation: 'policy:fake' }), /policy_mode_unsupported/)
  assert.throws(() => bindManagedRun(db, { ...bind, generation: 'grant:1' }), /generation_mismatch/)
  assert.equal(bindManagedRun(db, bind).status, 'bound')
  assert.equal(bindManagedRun(db, bind).replayed, true)
  assert.throws(() => bindManagedRun(db, { ...bind, initialFollowUps: 2 }), /request_conflict/)
  assert.throws(() => bindManagedRun(db, { ...bind, runId: 'other', requestId: 'other' }), /active_worker_already_bound/)
  await worker.ok('pc_read', read)
  assert.equal(row().status, 'running')
  reportManagedDecision(db, decision)
  await worker.error('pc_read', read, 'denied')
  assert.throws(() => resumeManagedRun(db, resume), /event_reconciliation_required/)
  ack()
  assert.throws(() => resumeManagedRun(db, { ...resume, prior: { ...resume.prior, terminationConfirmed: false },
    explicitAck: true, reason: 'explicit_uncertain_resume' }), /prior_state_uncertain/)
  assert.equal(resumeManagedRun(db, resume).attemptId, 'b')
  assert.equal(resumeManagedRun(db, resume).replayed, true)
  assert.throws(() => resumeManagedRun(db, { ...resume, requestId: 'different' }), /attempt_cas_mismatch/)
  assert.throws(() => unbindManagedRun(db, revoke), /stale_attempt/)
  const close = { ...revoke, attemptId: 'b' }
  assert.equal(unbindManagedRun(db, close).status, 'revoked')
  assert.equal(unbindManagedRun(db, close).replayed, true)
  assert.throws(() => resumeManagedRun(db, { ...resume, requestId: 'after', expectedAttemptId: 'b',
    prior: { ...resume.prior, attemptId: 'b' } }), /permanently_closed/)
  await worker.error('pc_read', read, 'denied')
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5)
})

test('host-only decisions and interruptions can resume idle live attempts after the usual checks', async t => {
  const { db, bind, resume, row, budget } = await setup(t)
  bindManagedRun(db, bind)
  let n = 0
  for (const reason of ['decision_resolved', 'interruption_cleared']) {
    for (const status of ['bound','running','review_candidate'] as const) {
      const attemptId = row().attempt_id
      const decisionRef = 'host-' + ++n
      const prior = { ...resume.prior, attemptId, decisionRef }
      const command = { ...resume, expectedAttemptId: attemptId, newAttemptId: 'next-' + n, requestId: 'resume-' + n,
        decisionRef, reason, prior }
      transaction(db, () => transitionManagedBinding(db, 'r', status, { attemptId, now: Date.now() }))
      assert.throws(() => resumeManagedRun(db, { ...command, prior: { ...prior, terminationConfirmed: false } }),
        /explicit_resume_required/)
      db.exec('UPDATE managed_budgets SET uncertain=1')
      assert.throws(() => resumeManagedRun(db, command), /explicit_resume_required/)
      db.exec('UPDATE managed_budgets SET uncertain=0')
      db.prepare("INSERT INTO managed_activity(id,run_id,attempt_id,boot) VALUES ('job','r',?,'test')").run(attemptId)
      assert.throws(() => resumeManagedRun(db, command), /pending_work_exists/)
      db.exec("DELETE FROM managed_activity WHERE id='job'")
      assert.equal(resumeManagedRun(db, command).attemptId, command.newAttemptId)
      assert.equal(resumeManagedRun(db, command).replayed, true)
      assert.equal(budget().effective_deadline, bind.deadline)
    }
  }
})

test('budget receipts guard the last allowance, mismatches and rollback of check reservation', async t => {
  const { bind, db, budget } = await setup(t)
  bindManagedRun(db, bind)
  const now = Date.now()
  const deduct = { requestId: 'pay', runId: 'r', attemptId: 'a', kind: 'follow_up' as const, delta: 1 as const, now }
  const pay = (requestId: string) => managedWrite(db, now, () => reserveDeduction(db, { ...deduct, requestId }))
  assert.equal(pay('pay'), 'deducted')
  assert.equal(pay('pay'), 'duplicate_receipt')
  assert.equal(pay('second'), 'exhausted')
  assert.equal(managedWrite(db, now, () => reserveDeduction(db, { ...deduct, kind: 'review' })), 'conflict')
  const check = { ...deduct, kind: 'check' as const, requestId: 'check1' }
  assert.throws(() => managedCommand(db, 'verify-prepare', check, now, () => {
    reserveDeduction(db, check)
    throw new Error('simulate failure')
  }), /simulate failure/)
  assert.equal(budget().checks_used, 0)
  const prepare = () => managedCommand(db, 'verify-prepare', check, now, () => {
    assert.equal(reserveDeduction(db, check), 'deducted')
    return { ok: true, executionAllowed: true }
  })
  assert.equal(prepare().executionAllowed, true)
  assert.equal(prepare().executionAllowed, false)
  assert.deepEqual(remaining(budget()), { followUps: 0, reviews: 1, checks: 0 })
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='budget_exhausted'").get()!.n, 1)
})

test('permanent stop and replacement require a current drain, external reconciliation and one closed ledger', async t => {
  const { bind, c, db, stop, row, budget, ack, resume } = await setup(t)
  await c.add('new-worker')
  bindManagedRun(db, bind)
  transaction(db, () => reserveDeduction(db, { requestId: 'pay', runId: 'r', attemptId: 'a', kind: 'follow_up', delta: 1, now: Date.now() }))
  assert.equal((await stop()).drained, true)
  assert.equal(row().status, 'revoked')
  assert.equal(budget().closed, 1)
  const next = { ...bind, requestId: 'next', runId: 'next', attemptId: 'b', workerAgent: 'new-worker',
    parentRunId: 'r', parentRelation: 'replacement' }
  ack()
  db.exec("UPDATE grant_stops SET ack_boot='previous'")
  assert.throws(() => bindManagedRun(db, next), /prior_grant_not_drained/)
  assert.equal((await stop()).drained, true)
  assert.throws(() => bindManagedRun(db, next), /prior_state_uncertain/)
  ack()
  const checked = { ...next, prior: resume.prior }
  assert.throws(() => bindManagedRun(db, checked), /exceeds_parent_budget/)
  const ok = { ...checked, initialFollowUps: 0 }
  assert.equal(bindManagedRun(db, ok).remainingFollowUps, 0)
  assert.throws(() => bindManagedRun(db, { ...ok, requestId: 'twice', runId: 'again' }), /replacement_already_claimed/)
})

test('a matching agent name on another connection still needs independent authority and a fresh drain', async t => {
  const { f, bind, db, stop, ack, resume } = await setup(t)
  const other = await f.connect()
  await other.add('worker')
  bindManagedRun(db, bind)
  const next = { ...bind, connection: other.connection, grantRef: 'independent', runId: 'r2', attemptId: 'b',
    requestId: 'next', parentRunId: 'r', parentRelation: 'replacement', prior: resume.prior }
  assert.equal((await stop()).drained, true)
  ack()
  assert.throws(() => bindManagedRun(db, { ...next, connection: bind.connection }), /prior_budget_unverified/)
  for (const flag of ['authorityIsolated','externalEffectsResolved','terminationConfirmed'])
    assert.throws(() => bindManagedRun(db, { ...next, prior: { ...next.prior, [flag]: false } }),
      /invalid_input|prior_state_uncertain/)
  db.exec("UPDATE grant_stops SET ack_boot='stale'")
  assert.throws(() => bindManagedRun(db, next), /prior_grant_not_drained/)
  assert.equal((await stop()).drained, true)
  ack()
  assert.equal(bindManagedRun(db, next).status, 'bound')
})

test('a corrupt ledger cannot roll back a different run’s revocation or open its own budget', async t => {
  const { c, bind, db, decision, tick, row } = await setup(t)
  await c.add('other')
  bindManagedRun(db, bind)
  bindManagedRun(db, { ...bind, runId: 'r2', attemptId: 'a2', requestId: 'bind2', workerAgent: 'other' })
  db.exec("UPDATE managed_budgets SET checks_used=1 WHERE run_id='r'")
  rotateGrant(db, bind.connection, 'other')
  tick()
  assert.equal(bindingFor(db,'r2')!.status, 'revoked')
  assert.equal(db.prepare("SELECT closed FROM managed_budgets WHERE run_id='r2'").get()?.closed, 1)
  assert.throws(() => reportManagedDecision(db, decision), /ledger_corrupt/)
  assert.throws(() => readBudget(db, row()), /ledger_corrupt/)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE run_id='r2'").get()?.n, 1)
})

test('generation change and clock expiry reconcile even when the next command is rejected', async t => {
  const { bind, db, decision, row, budget, tick } = await setup(t)
  bindManagedRun(db, bind)
  rotateGrant(db, bind.connection, bind.workerAgent)
  assert.equal(inspectBinding(db, row(), Date.now()).needsReconcile, true)
  assert.throws(() => reportManagedDecision(db, decision), /permanently_closed/)
  assert.equal(budget().closed, 1)
  tick()
  assert.equal(db.prepare('SELECT count(*) n FROM host_events_outbox').get()!.n, 1)
  assert.match(String(db.prepare('SELECT payload_json FROM host_events_outbox').get()!.payload_json), /generation_mismatch/)
  bindManagedRun(db, { ...bind, runId: 'r2', attemptId: 'a2', requestId: 'bind2', generation: 'grant:1' })
  db.exec('UPDATE grants SET expires=1')
  tick()
  assert.equal(bindingFor(db, 'r2')!.status, 'revoked')
  assert.equal(db.prepare('SELECT reason FROM grants').get()!.reason, 'expired')
})

test('all eight event types have strict payloads and a durable per-attempt sequence', async t => {
  const { bind, db } = await setup(t)
  bindManagedRun(db, bind)
  const approvalRef = '0123456789abcdef'
  const sha = 'a'.repeat(64)
  const now = Date.now()
  transaction(db, () => {
    const emit = <K extends import('../../src/harness/managed-store.ts').HostKind>(kind: K, data: import('../../src/harness/managed-store.ts').HostPayload<K>) =>
      appendHostEvent(db, 'r', 'a', kind, data, now)
    emit('approval_requested', { approvalRef, expiresAt: now, toolClass: 'command', reason: 'command' })
    emit('approval_resolved', { approvalRef, outcome: 'expired' })
    emit('decision_needed', { reasonCode: 'missing_check_spec' })
    emit('review_candidate', { submissionId: 's', receiptId: sha, specHash: sha, snapshotHash: sha })
    emit('follow_up_recommended', { reasonCode: 'verification_failed', remainingFollowUps: 1 })
    emit('execution_interrupted', { reasonCode: 'transport_error', uncertain: true })
    emit('blocked', { reasonCode: 'permission_denied', retryable: false })
    emit('budget_exhausted', { dimension: 'review', effectiveDeadline: bind.deadline, remaining: 0 })
    assert.throws(() => emit('untrusted' as never, {} as never), /invalid_event/)
    assert.throws(() => emit('decision_needed', { reasonCode: 'missing_check_spec', path: 'x'.repeat(5000) } as never), /invalid_event/)
  })
  assert.deepEqual(db.prepare('SELECT seq FROM host_events_outbox ORDER BY seq').all().map(r => r.seq), [1,2,3,4,5,6,7,8])
  // The relay accepts what the issuer stored, and the table names the same kinds as the contract.
  assert.equal(listHostEvents(db, { runId: 'r' }).events.length, 8)
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name='host_events_outbox'").get()!
  const kinds = /kind IN \(([^)]*)\)/.exec(String(sql))![1]!.match(/\w+/g)!
  assert.deepEqual(kinds.sort(), [...eventKinds].sort())
})


function deletion(id: string) {
  const input = { action: 'delete', key: hash(id).slice(0,12) }
  const preview = manageConnection('preview', input) as { revision: string }
  return () => manageConnection('apply', { ...input, revision: preview.revision })
}

test('a short event page skips a broken stream and still reports every attempt of the run', async t => {
  const { db, bind } = await setup(t)
  bindManagedRun(db, bind)
  const list = (limit: number, extra = {}) => listHostEvents(db, { runId: 'r', limit, ...extra })
  const empty = { runId: 'r', attemptId: 'a', lastSeq: 0, ackedThrough: 0, unacked: 0,
    missing: false, conflict: false, gap: false }
  assert.deepEqual(list(1).streams, [empty])

  transaction(db, () => {
    db.exec("INSERT INTO managed_attempts(run_id,attempt_id) VALUES ('r','broken'),('r','empty')")
    for (const attempt of ['broken','broken','broken','broken','a','a','a','a'])
      appendHostEvent(db, 'r', attempt, 'decision_needed', { reasonCode:'ambiguous_scope' }, 1)
    // A row beyond a hole must not extend the prefix, even if it has an ACK.
    db.exec("DELETE FROM host_events_outbox WHERE attempt_id='broken' AND seq=2")
    db.exec("UPDATE host_events_outbox SET acked_at=1 WHERE seq IN (1,3)")
    db.exec("UPDATE host_events_outbox SET gap=1 WHERE attempt_id='a' AND seq=1")
  })
  // Observe payload reads in SQLite itself, including skipped streams and lookahead.
  let bodies = 0
  db.function('observed_body', body => { bodies++; return body })
  db.exec(`CREATE TEMP VIEW host_events_outbox AS SELECT id,run_id,attempt_id,seq,event_id,kind,
    observed_body(payload_json) AS payload_json,payload_sha256,acked_at,conflict,gap FROM main.host_events_outbox`)
  const { events, streams, hasMore } = list(1)
  db.exec('DROP VIEW temp.host_events_outbox')
  assert.equal(bodies, 1)
  assert.deepEqual(events.map(e => [e.event.attemptId, e.event.seq]), [['a',2]])
  assert.equal(hasMore, true)
  assert.deepEqual(streams, [
    { ...empty, attemptId: 'broken', lastSeq: 4, ackedThrough: 1, unacked: 1, missing: true },
    { ...empty, lastSeq: 4, ackedThrough: 1, unacked: 2, gap: true },
    { ...empty, attemptId: 'empty' },
  ])
  assert.deepEqual(list(2).events.map(e => e.event.seq), [2,4])
  assert.equal(list(2).hasMore, false)
  assert.deepEqual(list(1, { attemptId:'a', afterSeq:2 }).events.map(e => [e.event.seq,e.acked]), [[3,true]])

  // Acknowledging 2 joins the already acknowledged 3, but stops before 4.
  const ack = (seq: number) => {
    const { eventId } = list(1, { attemptId:'a', afterSeq:seq-1 }).events[0]!.event
    const result = ackHostEvent(db, { runId:'r', attemptId:'a', seq, eventId, httpStatus:200,
      response:{ ok:true, status:'duplicate', seq, eventId } }, 2)
    assert.ok('ackedThrough' in result)
    return [result.ackedThrough, result.already]
  }
  assert.deepEqual(ack(2), [3,false])
  assert.deepEqual(ack(2), [3,true])
  assert.deepEqual(ack(4), [4,false])
  assert.deepEqual(ack(1), [4,true])
})

test('review binds deletion to the run, detaches a verifier and preserves its cancellation lock', async t => {
  const { f, bind, db, row, revoke, decision, ack } = await setup(t)
  const verifier = await f.connect()
  await verifier.add('verifier')
  db.prepare('INSERT INTO flags VALUES (?)').run('host-verifier:' + verifier.connection)
  const old = deletion(verifier.connection)
  const spec = { specRef: 's1', trustedVerifierRefs: ['v1'], requiredCheckIds: [], localSpecDigest: 'a'.repeat(64) }
  const input = { ...bind, ...spec, specHash: digest({ v: 1, ...spec }), verifyMode: 'optional',
    verifierAgent: 'verifier', verifierRef: 'v1', verifierConnection: verifier.connection, verifierGeneration: 'grant:0' }
  bindManagedRun(db, input)
  assert.equal(old().status, 'changed')
  const proof = { resultId: 'result', submissionId: null, snapshotHash: null, specHash: input.specHash, checks: [], matched: true }
  transaction(db, () => lockAcceptanceInTx(db, 'r', 'a', 'q', proof, Date.now()))
  assert.equal(deletion(verifier.connection)().status, 'ok')
  assert.equal(row().status, 'blocked')
  assert.equal(row().verifier_detached, 1)
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()!.status, 'cancel_requested')
  assert.throws(() => unbindManagedRun(db, { ...revoke, status: 'completed', acceptanceId: 'ok', queryId: 'q',
    acceptanceProof: { ...proof, resultId: 'wrong' } }), /invalid_decision/)
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()!.status, 'cancel_requested')
  assert.throws(() => reportManagedDecision(db, decision), /verifier_detached/)
  transaction(db, () => transitionManagedBinding(db, 'r', 'running', { attemptId: 'a', now: Date.now(), internal: true }))
  assert.equal(row().status, 'blocked')
  await until(() => !db.prepare('SELECT 1 FROM connection_cleanup WHERE id=?').get(verifier.connection))
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all())
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM "' + name + '"').all()).includes(verifier.connection), false, String(name))
  unbindManagedRun(db, revoke)
  assert.equal(deletion(bind.connection)().status, 'unavailable')
  cancelAcceptance(db, { runId: 'r', attemptId: 'a', queryId: 'q' })
  assert.equal(deletion(bind.connection)().status, 'unavailable')
  ack()
  assert.equal(deletion(bind.connection)().status, 'ok')
  assert.equal(row(), undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM managed_command_receipts').get()!.n, 0)
  assert.throws(() => bindManagedRun(db, bind), /request_conflict/)
})

test('worker authority loss after the server accepted closes once and cannot be reused for replacement', async t => {
  const { db, c, bind, revoke, row, stop, ack, resume, budget } = await setup(t)
  await c.add('next')
  bindManagedRun(db, bind)
  const proof = { resultId: 'result', submissionId: null, snapshotHash: null, specHash: null, checks: [], matched: true }
  transaction(db, () => lockAcceptanceInTx(db, 'r', 'a', 'query', proof, Date.now()))
  assert.equal((await stop()).drained, true)
  const complete = { ...revoke, status: 'completed', acceptanceId: 'accepted', queryId: 'query', acceptanceProof: proof }
  assert.throws(() => unbindManagedRun(db, { ...complete, queryId: 'wrong' }), /invalid_decision/)
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()?.status, 'cancel_requested')
  assert.throws(() => unbindManagedRun(db, complete), /run_permanently_closed/)
  assert.equal(row().status, 'revoked')
  assert.equal(budget().closed, 1)
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()?.status, 'accepted_unsettled')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  ack()
  assert.throws(() => bindManagedRun(db, { ...bind, requestId: 'next', runId: 'r2', attemptId: 'b',
    workerAgent: 'next', parentRunId: 'r', parentRelation: 'replacement', prior: resume.prior }), /prior_budget_unverified/)
})

test('completion requires a matching live acceptance lock and only the original request can replay', async t => {
  const { db, bind, revoke, budget } = await setup(t)
  bindManagedRun(db, bind)
  const proof = { resultId: 'result', submissionId: null, snapshotHash: null, specHash: null, checks: [], matched: true }
  const complete = { ...revoke, status: 'completed', acceptanceId: 'accepted', queryId: 'q', acceptanceProof: proof }
  assert.throws(() => unbindManagedRun(db, complete), /invalid_decision/)
  transaction(db, () => lockAcceptanceInTx(db, 'r', 'a', 'q', proof, Date.now()))
  assert.throws(() => unbindManagedRun(db, { ...complete, acceptanceProof: { ...proof, resultId: 'other' } }), /invalid_decision/)
  assert.equal(unbindManagedRun(db, complete).status, 'completed')
  assert.equal(budget().closed, 1)
  assert.equal(unbindManagedRun(db, complete).replayed, true)
  assert.throws(() => unbindManagedRun(db, { ...complete, requestId: 'other' }), /permanently_closed/)
})

async function piSetup(t: TestContext) {
  const setupData = await setup(t)
  const { bind, db, c, f } = setupData
  const folder = (name: string) => {
    const path = join(f.root, name)
    mkdirSync(path)
    return path
  }
  async function exchange(name: string) {
    const path = folder(name)
    await f.issue('--folder', path, '--write')
    const { id, label } = (await f.list('connections')).at(-1)
    await f.run('grant', 'add', label, name, '--folder', path, '--write')
    return { exchangeConnection: id as string, exchangeAgent: name }
  }
  bindManagedRun(db, { ...bind, mode: 'pi_bridge' })
  const managed = { runId: 'r', attemptId: 'a', connection: c.connection, ...await exchange('box') }
  const options = { agent: bind.workerAgent, task: 'r', generation: bind.generation, cwd: f.project, rpc: c.rpc,
    privateDir: folder('private'), exchangeDir: join(f.root, 'box'), deadline: bind.deadline, authorized: () => true,
    allow: ['pc_read'] as const, effort: 'max' as const, persistence: 'review' as const, followUps: 1, managed,
    async evidence(answer: string) {
      return { revision: 'v', checked: 'v', status: answer === 'bad' ? 'failed' as const : 'passed' as const }
    } }
  return { ...setupData, options, folder, exchange }
}

async function reply(box: string, step: number, reply: string) {
  const path = join(box, 'turn-' + step + '.json')
  await until(() => existsSync(path), 5000)
  const packet = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(packet.closed, undefined)
  writeFileSync(join(box, 'reply-' + step + '.json'), JSON.stringify({ id: packet.id, reply }))
}

test('Pi run and session are pinned across compaction and a drained exchange, review and follow-up charge separately', async t => {
  const { db, options, budget, folder, f, exchange, decision, resume, ack } = await piSetup(t)
  const task = await openIlsonTask(options)
  const box = options.exchangeDir
  const other = folder('other')
  try {
    await assert.rejects(openIlsonTask({ ...options, privateDir: other }), /run_locked/)
    const result = task.run('repair')
    await reply(box, 0, 'bad')
    await reply(box, 1, 'ok')
    await reply(box, 2, 'ok')
    assert.equal((await result).status, 'passed')
    task.compact('Retain the checked changes', 250)
    assert.deepEqual(remaining(budget()), { followUps: 0, reviews: 0, checks: 1 })
  } finally { task.dispose() }
  const history = SessionManager.open(join(options.privateDir, task.filename), options.privateDir)
  const beforeReview = history.getEntries().find(e => e.type === 'message' && e.message.role === 'assistant')!
  history.branch(beforeReview.id)
  history.appendCustomEntry('test.rewind', {})
  assert.equal(history.getBranch().some(e => e.type === 'custom' && e.customType === 'ilson.review'), false)
  assert.equal(history.getEntries().some(e => e.type === 'custom' && e.customType === 'ilson.review'), true)
  reportManagedDecision(db, decision)
  ack()
  assert.throws(() => resumeManagedRun(db, resume), /exchange_not_drained/)
  const stop = await f.list('grant-stop', options.managed.exchangeConnection, 'box', '--wait-ms', '5000')
  assert.equal(stop.drained, true)
  assert.equal(resumeManagedRun(db, resume).attemptId, 'b')
  const managed = { ...options.managed, ...await exchange('again'), attemptId: 'b' }
  const exchangeDir = join(f.root, 'again')
  await assert.rejects(openIlsonTask({ ...options, managed, exchangeDir, privateDir: other }), /private_dir_mismatch/)
  const second = await openIlsonTask({ ...options, managed, exchangeDir, resume: task.filename })
  try {
    const result = second.run('inspect')
    await reply(exchangeDir, 0, 'ok')
    assert.equal('review' in (await result), false)
    assert.equal(budget().reviews_used, 1)
    assert.equal(budget().follow_ups_used, 1)
  } finally { second.dispose() }
})

test('Pi stale lock conservatively marks the interrupted attempt and never opens its mailbox', async t => {
  const { options, row, budget, f } = await piSetup(t)
  mkdirSync(join(f.home, 'managed-locks'), { recursive: true })
  writeFileSync(lockFile(f.home, 'r'), '{}')
  await assert.rejects(openIlsonTask(options), /crash_recovered_uncertain/)
  assert.equal(row().status, 'uncertain')
  assert.equal(budget().uncertain, 1)
  assert.equal(existsSync(join(options.exchangeDir, 'turn-0.json')), false)
})


test('tick defers deletion on a failed expiry event, resolves the reference once and never dispatches', async t => {
  const { bind, db, row } = await setup(t)
  bindManagedRun(db, bind)
  const now = Date.now()
  const approvalRef = '1234567890abcdef'
  transaction(db, () => {
    authorizeOnce(db, bind.connection, 'demo', 'worker', 'pc_exec', {}, 'command', 'scope', now)
    const id = db.prepare('SELECT id FROM policy_approvals').get()!.id!
    db.prepare("INSERT INTO managed_approval_refs VALUES (?,'r','a',?,NULL)").run(id, approvalRef)
    transitionManagedBinding(db, 'r', 'awaiting_approval', { attemptId: 'a', now, internal: true })
    appendHostEvent(db, 'r', 'a', 'approval_requested', { approvalRef, toolClass: 'command', reason: 'command',
      expiresAt: now + 300000 }, now)
  })
  db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON host_events_outbox BEGIN SELECT RAISE(ABORT,'write failed'); END`)
  sweep(db, now + 300000)
  assert.equal(db.prepare('SELECT count(*) n FROM policy_approvals').get()!.n, 1)
  db.exec('DROP TRIGGER fail_event')
  sweep(db, now + 300000)
  sweep(db, now + 300000)
  transaction(db, () => reconcileManagedBindings(db, now + 1))
  assert.equal(db.prepare('SELECT count(*) n FROM policy_approvals').get()!.n, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='approval_resolved'").get()!.n, 1)
  assert.equal(row().status, 'blocked')
  assert.equal(db.prepare('SELECT count(*) n FROM managed_activity').get()!.n, 0)
})

test('outbox failure cannot roll back owner stop, and later reconciliation closes the ledger', async t => {
  const { bind, db, stop, tick, row, budget } = await setup(t)
  bindManagedRun(db, bind)
  db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON host_events_outbox BEGIN SELECT RAISE(ABORT,'write failed'); END`)
  assert.equal((await stop()).ended, true)
  assert.equal(db.prepare('SELECT ended FROM grants').get()!.ended, 1)
  db.exec('DROP TRIGGER fail_event')
  tick()
  assert.equal(row().status, 'revoked')
  assert.equal(budget().closed, 1)
})

test('Pi interruption while waiting leaves uncertainty even without a closing packet', async t => {
  const { options, db, row, budget } = await piSetup(t)
  let live = true
  const flow = await openIlsonTask({ ...options, authorized: () => live })
  try {
    const result = assert.rejects(flow.run('check'), /Incomplete|authorization/)
    await until(() => existsSync(join(options.exchangeDir, 'turn-0.json')))
    live = false
    await result
    assert.equal(row().status, 'uncertain')
    assert.equal(budget().uncertain, 1)
    assert.equal(existsSync(join(options.exchangeDir, 'turn-1.json')), false)
    assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='execution_interrupted'").get()!.n, 1)
  } finally { flow.dispose() }
})

test('effective deadline never increases and denies work after expiry even if the grant is live', async t => {
  const { db, bind, row, decision, resume, ack, budget } = await setup(t)
  bindManagedRun(db, bind)
  reportManagedDecision(db, decision)
  ack()
  resumeManagedRun(db, { ...resume, deadline: bind.deadline + 1000 })
  assert.equal(budget().effective_deadline, bind.deadline)
  for (let i = 0; i < 2; i++) transaction(db, () => reconcileManagedBindings(db, bind.deadline + i))
  assert.equal(row().status, 'blocked')
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='budget_exhausted'").get()!.n, 1)
  assert.throws(() => reportManagedDecision(db, { ...decision, attemptId: 'b', requestId: 'late' }, bind.deadline + 2),
    /budget_exhausted/)
})


test('live MCP job is counted once across monitor sync and losing the worker fences the attempt', async t => {
  const { bind, worker, db, row, budget, resume } = await setup(t)
  bindManagedRun(db, bind)
  await worker.ok('pc_exec', long('managed-job'))
  assert.equal(pendingWork(db, row(), Date.now()).activeTaskCount, 1)
  await until(() => !!db.prepare('SELECT 1 FROM manager_tasks WHERE ended IS NULL').get())
  assert.equal(pendingWork(db, row(), Date.now()).activeTaskCount, 1)
  assert.throws(() => resumeManagedRun(db, { ...resume, reason: 'follow_up_approved' }), /pending_work_exists/)
  worker.worker()!.child.kill()
  await until(() => row().status === 'uncertain')
  assert.equal(budget().uncertain, 1)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='execution_interrupted'").get()!.n, 1)
  await worker.error('pc_read', read, 'denied')
})

test('corrupt parent ledger cannot fund another assignment after drain', async t => {
  const { db, bind, c, stop, ack, resume } = await setup(t)
  await c.add('next')
  bindManagedRun(db, bind)
  await stop()
  ack()
  db.exec('UPDATE managed_budgets SET initial_follow_ups=20')
  assert.throws(() => bindManagedRun(db, { ...bind, runId: 'next', attemptId: 'next', requestId: 'other',
    workerAgent: 'next', parentRunId: 'r', parentRelation: 'replacement', prior: resume.prior }), /prior_budget_unverified/)
  assert.equal(bindingFor(db, 'next'), undefined)
})


test('different runs cannot write the same canonical Pi session, and release allows another writer', async t => {
  const { f } = await setup(t)
  const name = 'session.jsonl'
  writeFileSync(join(f.root, name), '{}')
  const lock = (run: string) => acquireManagedLock(f.home, run, 'a', f.root, name, () => assert.fail('unexpected stale lock'))
  const release = await lock('first')
  try { await assert.rejects(lock('second'), /session_locked/) } finally { release() }
  const next = await lock('second')
  next()
})

for (const blocked of [false, true]) test('startup handles previous-boot managed activity before admission (deferred=' + blocked + ')', async t => {
  const { bind, c, db, f, row, worker } = await setup(t)
  const other = await c.add('other')
  bindManagedRun(db, bind)
  bindManagedRun(db, { ...bind, requestId:'bind-other', runId:'other', attemptId:'other-a', workerAgent:other.agent })
  await worker.ok('pc_read', read)
  f.http.close()
  await f.closed
  db.exec(`INSERT INTO managed_activity(id,run_id,attempt_id,boot) VALUES ('orphan','r','a','old');
    CREATE TABLE admissions(id TEXT);
    CREATE TRIGGER record_admission AFTER INSERT ON managed_activity WHEN NEW.run_id='r'
      BEGIN INSERT INTO admissions VALUES(NEW.id); END`)
  if (blocked) db.exec(`CREATE TRIGGER block_cleanup BEFORE DELETE ON managed_activity WHEN OLD.id='orphan'
    BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`)
  const router = await startRouter({ local:true, port:Number(new URL(f.url).port) })
  try {
    if (!blocked) assert.equal(row().status, 'uncertain', 'not reconciled at startup')
    // Check admission itself, not whether a command happened to finish.
    const reply = await worker.call('pc_read', read)
    assert.equal(db.prepare('SELECT count(*) n FROM admissions').get()!.n, 0, 'new ticket issued for an orphaned attempt')
    assert.equal(reply.error?.code, 'denied')
    assert.equal((await other.ok('pc_read', read)).text, 'original')
    if (blocked) {
      db.exec('DROP TRIGGER block_cleanup')
      await until(() => row().status === 'uncertain')
    }
  } finally {
    router.http.close()
    await router.closed
  }
})

test('a known managed result is retried after a completion write failure in the same boot', async t => {
  const { bind, worker, db, row, budget, resume } = await setup(t)
  bindManagedRun(db, bind)
  const count = () => pendingWork(db, row(), Date.now()).activeTaskCount
  const proof = { resultId:'read', submissionId:null, snapshotHash:null, specHash:null, checks:[], matched:true }
  const accept = () => lockAcceptanceInTx(db, 'r', 'a', 'query', proof, Date.now())
  db.exec(`CREATE TRIGGER fail_finish BEFORE DELETE ON managed_activity BEGIN SELECT RAISE(ABORT, 'write failed'); END`)
  assert.equal((await worker.ok('pc_read', read)).text, 'original')
  assert.equal(count(), 1)
  assert.throws(() => transaction(db, accept), /pending_work_exists/)
  assert.throws(() => resumeManagedRun(db, resume), /pending_work_exists/)
  db.exec('DROP TRIGGER fail_finish')
  await until(() => count() === 0)
  assert.equal(budget().uncertain, 0)
  db.exec('BEGIN IMMEDIATE')
  try { accept() } finally { db.exec('ROLLBACK') } // Exercise resume independently on the same attempt.
  assert.equal(resumeManagedRun(db, resume).attemptId, 'b')
})

test('a known background completion survives a failed managed activity deletion', async t => {
  const { f, bind, worker, db, row, budget, resume } = await setup(t)
  bindManagedRun(db, bind)
  const script = 'const t=setInterval(()=>{if(require("node:fs").existsSync("finish.txt")) clearInterval(t)},20)'
  const job = await worker.ok('pc_exec', { op:'finish-later', program:process.execPath, args:['-e',script], waitSeconds:0 })
  assert.equal(job.status, 'running')
  const original = worker.worker()
  db.exec(`CREATE TRIGGER refuse_job_finish BEFORE DELETE ON managed_activity BEGIN SELECT RAISE(ABORT,'locked'); END`)
  try {
    writeFileSync(join(f.project, 'finish.txt'), '')
    const finished = () => db.prepare("SELECT result FROM manager_tasks WHERE tool='pc_exec' AND ended IS NOT NULL").get()
    await until(() => !!finished())
    assert.equal(finished()!.result, 'ok')
    assert.equal(pendingWork(db, row(), Date.now()).activeTaskCount, 1)
    assert.throws(() => resumeManagedRun(db, resume), /pending_work_exists/)
  } finally { db.exec('DROP TRIGGER refuse_job_finish') }
  await until(() => pendingWork(db, row(), Date.now()).activeTaskCount === 0)
  assert.ok(worker.worker() === original)
  assert.equal(budget().uncertain, 0)
  assert.equal(resumeManagedRun(db, resume).attemptId, 'b')
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { managedCli, ManagedCliFailure, type ManagedCliOptions } from '../../src/harness/managed-cli.ts'
import { validHostEvent } from '../../src/harness/host-events.ts'
import { deleteConnection } from '../../src/core/delete-connection.ts'
import { appendHostEvent, digest } from '../../src/harness/managed-store.ts'
import { transaction } from '../../src/state.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { engine } from './fixture.ts'

type Data = Record<string, any>
// The router and these CLI calls must share one clock: a frozen router clock behind the grant's
// recorded wall time reads as clock rollback and ends the grant.
type Engine = Awaited<ReturnType<typeof engine>>
const cliPath = join(import.meta.dirname, '..', '..', 'src', 'cli.ts')
const hour = 3_600_000

async function ok(command: string, input?: unknown, args = ['--json'], options: ManagedCliOptions = {}): Promise<Data> {
  const body = JSON.parse(await managedCli(command, args, async () => input, Date.now, options))
  assert.equal(body.ok, true)
  return body
}
async function refused(command: string, input: unknown, code: string | RegExp, args = ['--json'],
                       options: ManagedCliOptions = {}): Promise<Data> {
  let body: Data | undefined
  await assert.rejects(managedCli(command, args, async () => input, Date.now, options), error => {
    assert.ok(error instanceof ManagedCliFailure, String(error))
    body = JSON.parse(error.message)
    return true
  })
  assert.equal(body!.ok, false)
  if (typeof code === 'string') assert.equal(body!.code, code, JSON.stringify(body))
  else assert.match(body!.code, code)
  return body!
}

function child(home: string, args: string[], stdin?: string) {
  return new Promise<{ code: number | null, stdout: string, stderr: string }>((resolve, reject) => {
    const p = spawn(process.execPath, [cliPath, ...args], { windowsHide: true,
      env: { ...process.env, ILSON_HOME: home, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false' } })
    let stdout = '', stderr = ''
    p.stdout.setEncoding('utf8').on('data', d => { stdout += d })
    p.stderr.setEncoding('utf8').on('data', d => { stderr += d })
    p.on('error', reject)
    p.on('close', code => resolve({ code, stdout, stderr }))
    p.stdin.on('error', () => {})
    p.stdin.end(stdin ?? '')
  })
}

function database(f: Engine) {
  const db = new DatabaseSync(join(f.home, 'state.db'), { timeout: 5000 })
  db.exec('PRAGMA foreign_keys=ON')
  return db
}
const tables = (f: Engine) => {
  const db = new DatabaseSync(join(f.home, 'state.db'), { readOnly: true })
  try { return db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => String(r.name)) }
  finally { db.close() }
}

async function generation(connection: string, agent: string, kind: 'workers' | 'verifiers' = 'workers') {
  const entry = (await ok('host-registration'))[kind].find((e: Data) => e.connection === connection && e.agent === agent)
  assert.ok(entry, 'registered ' + agent)
  return entry.generation as string
}

const deadline = Date.now() + hour
async function bind(connection: string, agent: string, runId: string, extra: Data = {}) {
  return ok('managed-bind', {
    requestId: 'bind-' + runId, runId, attemptId: runId + '-a1', connection, workerAgent: agent,
    generation: await generation(connection, agent), grantRef: 'g-' + runId, mode: 'mcp', verifyMode: 'none',
    deadline, initialFollowUps: 2, initialReviewCap: 1, initialCheckCap: 0, ...extra,
  })
}

// Resume and acceptance need a known task count, which needs a live, synchronized router.
// Under load its heartbeat can lag, and the ledger then refuses (fail-closed). Wait for it.
async function idle(runId: string) {
  const end = performance.now() + 15_000
  for (;;) {
    if ((await ok('host-state', undefined, ['--run', runId, '--json'])).workState.activeTaskCount === 0) return
    assert.ok(performance.now() < end, 'the task count stayed unknown')
    await delay(50)
  }
}

const accepted = (e: Data) => ({ httpStatus: 201, response: { ok: true, status: 'accepted', eventId: e.eventId, seq: e.seq } })
const duplicate = (e: Data) => ({ httpStatus: 200, response: { ok: true, status: 'duplicate', eventId: e.eventId, seq: e.seq } })
const ack = (e: Data, answer: Data) => ok('host-events', { runId: e.runId, attemptId: e.attemptId, eventId: e.eventId,
  seq: e.seq, ...answer }, ['ack', '--json'])
const ackRefused = (e: Data, answer: Data, code: string) => refused('host-events', { runId: e.runId,
  attemptId: e.attemptId, eventId: e.eventId, seq: e.seq, ...answer }, code, ['ack', '--json'])

test('reads never create a home, and the process contract uses stdin, stdout, stderr and the exit code', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-managed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'absent')
  for (const args of [['host-state', '--json'], ['host-events', '--json'], ['host-registration', '--json'],
                      ['host-state', '--run', 'wr_1', '--json']]) {
    const r = await child(home, args)
    assert.equal(r.code, 1)
    assert.equal(r.stdout, '')
    assert.deepEqual(JSON.parse(r.stderr), { ok: false, code: 'uninitialized' })
  }
  // A write with valid input still refuses to initialize an absent home.
  const write = await child(home, ['managed-decision', '--json'], '{"requestId":"r","runId":"x","attemptId":"y","reasonCode":"ambiguous_scope"}')
  assert.equal(write.code, 1)
  assert.deepEqual(JSON.parse(write.stderr), { ok: false, code: 'uninitialized' })
  assert.equal(existsSync(home), false)
  // Input problems are reported without echoing the input.
  for (const [args, stdin, code] of [
    [['managed-bind', '--json'], '{"runId":', 'invalid_input'],
    [['managed-bind', '--json'], JSON.stringify({ pad: 'x'.repeat(70_000) }), 'invalid_input'],
    [['managed-bind', '--json', '--run', 'x'], '{}', 'invalid_arguments'],
    [['managed-bind'], '{}', 'invalid_arguments'],
    [['host-events', 'ack'], '{}', 'invalid_arguments'],
    [['host-state', '--run'], '', 'invalid_arguments'],
    [['host-events', '--limit', '101', '--json'], '', 'uninitialized'],
  ] as const) {
    const r = await child(home, [...args], stdin)
    assert.equal(r.code, 1, args.join(' '))
    assert.deepEqual(JSON.parse(r.stderr), { ok: false, code }, args.join(' '))
    assert.ok(!r.stderr.includes('xxxx'))
  }
  assert.equal(existsSync(home), false)
})

test('a standalone home stays without managed tables while the host reads it', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  await c.add('one')
  const before = tables(f)
  assert.deepEqual(await ok('host-state'), { ok: true, runs: [] })
  assert.deepEqual(await ok('host-events'), { ok: true, events: [], hasMore: false, streams: [] })
  await refused('host-state', undefined, 'unknown_run', ['--run', 'wr_1', '--json'])
  await refused('host-events', undefined, 'unknown_run', ['--run', 'wr_1', '--json'])
  await refused('host-events', undefined, 'invalid_input', ['--attempt', 'a', '--json'])
  const registration = await ok('host-registration')
  assert.deepEqual(registration.workers, [{ connection: c.connection, agent: 'one', generation: 'legacy:0', live: true,
    supported: true, reasonCode: null, boundRunId: null }])
  assert.deepEqual(registration.verifiers, [])
  // A refused acknowledgement or cancellation does not install anything either.
  await refused('acceptance-cancel', { queryId: 'q', runId: 'r', attemptId: 'a' }, 'unknown_query')
  await refused('host-events', { runId: 'r', attemptId: 'a', eventId: 'evt_1', seq: 1, httpStatus: 201,
    response: { ok: true, status: 'accepted', eventId: 'evt_1', seq: 1 } }, 'unknown_run', ['ack', '--json'])
  assert.deepEqual(tables(f), before)
  assert.ok(!before.includes('managed_bindings'))
  // The real process reads the same home and answers on stdout.
  const r = await child(f.home, ['host-registration', '--json'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), registration)
})

test('bind, replay, decision, the eight kinds and ordered acknowledgement', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  await c.add('one')
  const bound = await bind(c.connection, 'one', 'wr_1')
  assert.equal(bound.status, 'bound')
  assert.equal(bound.replayed, false)
  assert.equal(bound.grantGenerationDigest, digest({ grantRef: 'g-wr_1', grantGeneration: 'legacy:0' }))
  // The same request replays its receipt and never authorizes new work.
  const replay = await bind(c.connection, 'one', 'wr_1')
  assert.equal(replay.replayed, true)
  assert.equal(replay.executionAllowed, false)
  await refused('managed-bind', { requestId: 'bind-wr_1', runId: 'wr_1', attemptId: 'wr_1-a1', connection: c.connection,
    workerAgent: 'one', generation: 'legacy:0', grantRef: 'g-wr_1', mode: 'mcp', verifyMode: 'none',
    deadline, initialFollowUps: 1, initialReviewCap: 1, initialCheckCap: 0 }, 'request_conflict')
  // Child and fork bindings are not accepted in v1, nor a second run for the same participant.
  await refused('managed-bind', { requestId: 'bind-x', runId: 'wr_x', attemptId: 'wr_x-a1', connection: c.connection,
    workerAgent: 'one', generation: 'legacy:0', grantRef: 'g', mode: 'mcp', verifyMode: 'none', deadline: Date.now() + hour,
    initialFollowUps: 0, initialReviewCap: 0, initialCheckCap: 0, parentRunId: 'wr_1', parentRelation: 'fork' }, 'invalid_input')
  await refused('managed-bind', { requestId: 'bind-y', runId: 'wr_y', attemptId: 'wr_y-a1', connection: c.connection,
    workerAgent: 'one', generation: 'legacy:0', grantRef: 'g', mode: 'mcp', verifyMode: 'none', deadline: Date.now() + hour,
    initialFollowUps: 0, initialReviewCap: 0, initialCheckCap: 0 }, 'active_worker_already_bound')

  const state = await ok('host-state', undefined, ['--run', 'wr_1', '--json'])
  assert.deepEqual(Object.keys(state.workState).sort(), ['activeTaskCount', 'attemptId', 'deadlineAt', 'exchangePending',
    'grantGenerationDigest', 'grantLive', 'lastSeq', 'pendingApprovalCount', 'pendingCheckCount', 'remaining', 'runId'])
  assert.equal(state.workState.grantLive, true)
  assert.deepEqual(state.workState.remaining, { followUps: 2, checks: 0, reviews: 1 })
  assert.equal(state.workState.lastSeq, 0)
  assert.equal(state.local.dotTerminationProved, false)
  assert.equal(state.local.sharedConnectionIdentityProved, false)
  assert.ok(!JSON.stringify(state).includes(f.project))

  const decided = await ok('managed-decision', { requestId: 'dec-1', runId: 'wr_1', attemptId: 'wr_1-a1',
    reasonCode: 'ambiguous_scope' })
  assert.equal(decided.status, 'awaiting_decision')
  await refused('managed-decision', { requestId: 'dec-2', runId: 'wr_1', attemptId: 'wr_1-a1', reasonCode: 'run it now' },
    'invalid_input')

  // Every kind the issuer stores passes the relay's own check unchanged.
  const db = database(f)
  const ref = '0123456789abcdef'
  const samples = [
    ['approval_requested', { approvalRef: ref, toolClass: 'command', reason: 'command', expiresAt: Date.now() + 60_000 }],
    ['approval_resolved', { approvalRef: ref, outcome: 'denied' }],
    ['review_candidate', { submissionId: 'sub_1', receiptId: 'a'.repeat(64), specHash: 'b'.repeat(64), snapshotHash: 'c'.repeat(64) }],
    ['follow_up_recommended', { reasonCode: 'verification_failed', remainingFollowUps: 1 }],
    ['blocked', { reasonCode: 'permission_denied', retryable: true }],
    ['budget_exhausted', { dimension: 'checks', remaining: 0, effectiveDeadline: Date.now() + hour }],
    ['execution_interrupted', { reasonCode: 'worker_lost', uncertain: true }],
  ] as const
  transaction(db, () => {
    for (const [kind, payload] of samples) appendHostEvent(db, 'wr_1', 'wr_1-a1', kind, payload as never, Date.now())
  })
  db.close()
  const listed = await ok('host-events', undefined, ['--run', 'wr_1', '--json'])
  assert.deepEqual(listed.events.map((e: Data) => e.event.kind), ['decision_needed', ...samples.map(s => s[0])])
  assert.deepEqual(listed.events.map((e: Data) => e.event.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  for (const { event } of listed.events) {
    assert.ok(validHostEvent(event))
    assert.deepEqual(Object.keys(event).sort(), ['attemptId', 'eventId', 'kind', 'payload', 'runId', 'seq', 'v'])
  }
  const [one, two, three] = listed.events.map((e: Data) => e.event)
  // The validator refuses unknown kinds, extra fields, free text and oversized payloads.
  assert.equal(validHostEvent({ ...one, kind: 'command' }), false)
  assert.equal(validHostEvent({ ...one, payload: { ...one.payload, detail: 'C:\\secret' } }), false)
  assert.equal(validHostEvent({ ...one, sender: 'dot' }), false)
  assert.equal(validHostEvent({ ...two, payload: { ...two.payload, toolClass: 'pc_exec' } }), false)
  assert.equal(validHostEvent({ ...one, kind: 'blocked', payload: { reasonCode: 'x'.repeat(5000), retryable: true } }), false)

  // 1, 3, 2, 3: the early 3 is refused and only contiguous answers close envelopes.
  assert.equal((await ack(one, accepted(one))).ackedThrough, 1)
  const early = await ackRefused(three, duplicate(three), 'seq_not_contiguous')
  assert.equal(early.resendFromSeq, 2)
  assert.equal((await ack(two, accepted(two))).ackedThrough, 2)
  assert.equal((await ack(three, duplicate(three))).ackedThrough, 3)
  assert.equal((await ack(three, duplicate(three))).already, true)
  // Answers that do not name the same envelope, or do not fit the contract, close nothing.
  await ackRefused(three, { httpStatus: 201, response: { ok: true, status: 'accepted', eventId: one.eventId, seq: 3 } },
    'response_mismatch')
  await ackRefused(three, { httpStatus: 200, response: { ok: true, status: 'accepted', eventId: three.eventId, seq: 3 } },
    'invalid_response')
  await ackRefused(three, { httpStatus: 202, response: {} }, 'invalid_response')
  const four = listed.events[3].event
  assert.equal((await ackRefused(four, { httpStatus: 429, response: { ok: false, status: 'rate_limited' } }, 'rate_limited'))
    .retryable, true)
  assert.equal((await ackRefused(four, { httpStatus: 404, response: { ok: false, status: 'unknown_run' } }, 'unknown_run'))
    .retryable, false)
  // The server lost 2 and 3 after closing them: hold until both are resent and answered again.
  const gap = await ackRefused(four, { httpStatus: 409, response: { ok: false, status: 'seq_gap', expectedSeq: 2 } }, 'seq_gap')
  assert.equal(gap.resendFromSeq, 2)
  assert.ok((await ok('host-state', undefined, ['--run', 'wr_1', '--json'])).holdReasons.includes('event_gap'))
  const resend = await ok('host-events', undefined, ['--run', 'wr_1', '--attempt', 'wr_1-a1', '--after-seq', '1', '--limit', '2', '--json'])
  assert.deepEqual(resend.events.map((e: Data) => [e.event.seq, e.acked, e.gap]), [[2, true, true], [3, true, true]])
  assert.equal(resend.hasMore, true)
  await ack(two, accepted(two))
  await ack(three, accepted(three))
  assert.ok(!(await ok('host-state', undefined, ['--run', 'wr_1', '--json'])).holdReasons.includes('event_gap'))
  // A conflicting answer stops that stream for comparison. It is not listed for resending.
  await ackRefused(four, { httpStatus: 409, response: { ok: false, status: 'event_conflict' } }, 'event_conflict')
  await ackRefused(four, accepted(four), 'event_conflict')
  const held = await ok('host-state', undefined, ['--run', 'wr_1', '--json'])
  assert.ok(held.holdReasons.includes('event_conflict'))
  assert.deepEqual((await ok('host-events', undefined, ['--run', 'wr_1', '--json'])).events, [])
  // No resume while the stream is unsettled.
  await refused('managed-resume', { requestId: 'res-1', runId: 'wr_1', expectedAttemptId: 'wr_1-a1',
    newAttemptId: 'wr_1-a2', decisionRef: 'dec-ref-1', reason: 'decision_resolved', explicitAck: false,
    prior: { attemptId: 'wr_1-a1', decisionRef: 'dec-ref-1', externalEffectsResolved: true, authorityIsolated: true,
      terminationConfirmed: true } }, /^(pending_work_exists|event_reconciliation_required)$/)
  await refused('managed-resume', { requestId: 'res-2', runId: 'wr_1', expectedAttemptId: 'wr_1-old',
    newAttemptId: 'wr_1-a2', decisionRef: 'dec-ref-2', reason: 'decision_resolved', explicitAck: false,
    prior: { attemptId: 'wr_1-old', decisionRef: 'dec-ref-2', externalEffectsResolved: true, authorityIsolated: true,
      terminationConfirmed: true } }, 'attempt_cas_mismatch')

  // Revoke closes the run for good. A past attempt cannot close a newer one.
  await refused('managed-unbind', { requestId: 'unb-0', runId: 'wr_1', attemptId: 'wr_1-old', status: 'revoked' }, 'stale_attempt')
  const revoked = await ok('managed-unbind', { requestId: 'unb-1', runId: 'wr_1', attemptId: 'wr_1-a1', status: 'revoked' })
  assert.equal(revoked.status, 'revoked')
  const again = await ok('managed-unbind', { requestId: 'unb-1', runId: 'wr_1', attemptId: 'wr_1-a1', status: 'revoked' })
  assert.equal(again.replayed, true)
  assert.equal(again.executionAllowed, false)
  await refused('managed-resume', { requestId: 'res-3', runId: 'wr_1', expectedAttemptId: 'wr_1-a1',
    newAttemptId: 'wr_1-a3', decisionRef: 'dec-ref-3', reason: 'decision_resolved', explicitAck: false,
    prior: { attemptId: 'wr_1-a1', decisionRef: 'dec-ref-3', externalEffectsResolved: true, authorityIsolated: true,
      terminationConfirmed: true } }, 'run_permanently_closed')
  assert.equal((await ok('host-state', undefined, ['--run', 'wr_1', '--json'])).holdReasons.includes('run_closed'), true)
})

test('owner discards only the reviewed closed tail with an exact loss receipt and never advances ACK', async t => {
  let db: DatabaseSync
  t.after(() => db?.close())
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  await c.add('one')
  await bind(c.connection, 'one', 'loss')
  db = database(f)
  const target = { runId: 'loss', attemptId: 'loss-a1' }
  transaction(db, () => {
    for (let i = 0; i < 3; ++i) appendHostEvent(db, target.runId, target.attemptId,
      'decision_needed', { reasonCode: 'ambiguous_scope' }, Date.now())
  })
  const args = ['discard', '--json']
  const range = { ...target, firstSeq: 2, lastSeq: 3, lossId: randomUUID() }
  const receipt = { ...range, historyIncomplete: true }
  const input = { ...range, confirmDiscard: true, receipt }
  const events = (await ok('host-events')).events.map((row: Data) => row.event)
  await ack(events[0], accepted(events[0]))
  await refused('host-events', input, 'closed_binding_required', args)
  await ok('managed-unbind', { ...target, requestId: 'close', status: 'revoked' })
  const remove = () => transaction(db, () => deleteConnection(db, c.connection))
  assert.throws(remove)
  for (const change of [{ runId: 'other' }, { attemptId: 'wrong' }, { firstSeq: 1 }, { lastSeq: 4 }, { lossId: randomUUID() }])
    await refused('host-events', { ...input, receipt: { ...receipt, ...change } }, 'loss_receipt_mismatch', args)
  for (const change of [{ confirmDiscard: false }, { receipt: undefined }, { receipt: { ...receipt, historyIncomplete: false } }])
    await refused('host-events', { ...input, ...change }, 'invalid_input', args)
  for (const change of [{ firstSeq: 1 }, { firstSeq: 3 }, { lastSeq: 2 }, { lastSeq: 4 }])
    await refused('host-events', { ...input, ...change, receipt: { ...receipt, ...change } }, 'loss_range_mismatch', args)
  assert.equal(db.prepare('SELECT count(*) n FROM host_events_outbox').get()?.n, 3)
  const result = await child(f.home, ['host-events', ...args], JSON.stringify(input))
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).status, 'discarded')
  assert.equal((await ok('host-events', input, args)).replayed, true)
  const { streams: [stream] } = await ok('host-events', undefined, ['--run','loss','--json'])
  assert.deepEqual([stream.ackedThrough, stream.lastSeq, stream.unacked, stream.missing, stream.historyIncomplete],
    [1, 3, 0, true, true])
  assert.equal(stream.losses[0].lossId, range.lossId)
  await ackRefused(events[1], accepted(events[1]), 'unknown_event')
  remove()
  assert.deepEqual(JSON.parse(String(db.prepare('SELECT receipt_json FROM host_event_losses').get()?.receipt_json)), receipt)
  assert.equal((await ok('host-events', input, args)).replayed, true)
})

test('acceptance lock: replay, cancel first, confirm first and no revival by a late retry', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  await c.add('one')
  await bind(c.connection, 'one', 'wr_2')
  const query = (queryId: string) => ({ queryId, runId: 'wr_2', attemptId: 'wr_2-a1', resultId: 'res_1',
    submissionId: null, snapshotHash: null, specHash: null })
  await idle('wr_2')
  const first = await ok('acceptance-lock', query('q1'))
  assert.equal(first.status, 'locked', JSON.stringify(first))
  assert.deepEqual(first.acceptanceProof, { resultId: 'res_1', submissionId: null, snapshotHash: null, specHash: null,
    checks: [], matched: true })
  assert.equal((await ok('acceptance-lock', query('q1'))).replayed, true)
  await refused('acceptance-lock', { ...query('q1'), resultId: 'res_2' }, 'request_conflict')
  const second = await ok('acceptance-lock', query('q2'))
  assert.deepEqual([second.status, second.reasonCode, second.acceptanceProof.matched], ['unmatched', 'acceptance_locked', false])
  assert.ok((await ok('host-state', undefined, ['--run', 'wr_2', '--json'])).holdReasons.includes('acceptance_locked'))
  // The lock blocks a resume until the server decides.
  await refused('managed-resume', { requestId: 'res-1', runId: 'wr_2', expectedAttemptId: 'wr_2-a1',
    newAttemptId: 'wr_2-a2', decisionRef: 'dr-1', reason: 'follow_up_approved', explicitAck: false,
    prior: { attemptId: 'wr_2-a1', decisionRef: 'dr-1', externalEffectsResolved: true, authorityIsolated: true,
      terminationConfirmed: true } }, 'acceptance_locked')
  // Cancel first: the lock is released, a repeat answers the same, a late retry stays cancelled.
  const cancelled = await ok('acceptance-cancel', { queryId: 'q1', runId: 'wr_2', attemptId: 'wr_2-a1' })
  assert.deepEqual(cancelled.workState, { queryId: 'q1', runId: 'wr_2', attemptId: 'wr_2-a1', status: 'cancelled' })
  assert.equal((await ok('acceptance-cancel', { queryId: 'q1', runId: 'wr_2', attemptId: 'wr_2-a1' })).replayed, true)
  const late = await ok('acceptance-lock', query('q1'))
  assert.deepEqual([late.status, late.acceptanceProof.matched], ['cancelled', false])
  await refused('managed-unbind', { requestId: 'unb-q1', runId: 'wr_2', attemptId: 'wr_2-a1', status: 'completed',
    acceptanceId: 'acc_1', queryId: 'q1', acceptanceProof: first.acceptanceProof }, 'invalid_decision')
  // Confirm first: completion settles the lock; a cancellation arriving later changes nothing.
  await idle('wr_2')
  const third = await ok('acceptance-lock', query('q3'))
  assert.equal(third.status, 'locked', JSON.stringify(third))
  const done = await ok('managed-unbind', { requestId: 'unb-q3', runId: 'wr_2', attemptId: 'wr_2-a1', status: 'completed',
    acceptanceId: 'acc_3', queryId: 'q3', acceptanceProof: third.acceptanceProof })
  assert.equal(done.status, 'completed')
  await refused('acceptance-cancel', { queryId: 'q3', runId: 'wr_2', attemptId: 'wr_2-a1' }, 'acceptance_completed')
  const replayed = await ok('acceptance-lock', query('q3'))
  assert.deepEqual([replayed.status, replayed.acceptanceId, replayed.acceptanceProof.matched], ['completed', 'acc_3', true])
})

test('a verifier detached after matched=true cancels the lock and leaves the settlement incomplete', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const worker = await f.connect()
  await worker.add('one')
  const host = await f.connect()
  await host.add('check')
  const db = database(f)
  db.prepare('INSERT INTO flags VALUES (?)').run('host-verifier:' + host.connection)
  db.close()
  const registration = await ok('host-registration')
  assert.deepEqual(registration.verifiers.map((v: Data) => [v.connection, v.agent, v.live]), [[host.connection, 'check', true]])
  assert.ok(!registration.workers.some((w: Data) => w.connection === host.connection))
  const spec = { v: 1, specRef: 's1', localSpecDigest: 'd'.repeat(64), requiredCheckIds: [], trustedVerifierRefs: ['v1'] }
  const specHash = digest(spec)
  // The host-only verifier must be another connection than the worker's.
  await refused('managed-bind', { requestId: 'bind-same', runId: 'wr_s', attemptId: 'wr_s-a1', connection: worker.connection,
    workerAgent: 'one', generation: 'legacy:0', grantRef: 'g', mode: 'mcp', verifyMode: 'optional', deadline: Date.now() + hour,
    initialFollowUps: 0, initialReviewCap: 0, initialCheckCap: 0, verifierConnection: worker.connection, verifierAgent: 'one',
    verifierGeneration: 'legacy:0', verifierRef: 'v1', specRef: 's1', localSpecDigest: spec.localSpecDigest, specHash,
    trustedVerifierRefs: ['v1'] }, 'same_worker_verifier_connection')
  await bind(worker.connection, 'one', 'wr_3', { verifyMode: 'optional', verifierConnection: host.connection,
    verifierAgent: 'check', verifierGeneration: await generation(host.connection, 'check', 'verifiers'), verifierRef: 'v1',
    specRef: 's1', localSpecDigest: spec.localSpecDigest, specHash, trustedVerifierRefs: ['v1'] })
  const query = (queryId: string) => ({ queryId, runId: 'wr_3', attemptId: 'wr_3-a1', resultId: 'res_1',
    submissionId: null, snapshotHash: null, specHash })
  await idle('wr_3')
  const locked = await ok('acceptance-lock', query('q1'))
  assert.equal(locked.acceptanceProof.matched, true, JSON.stringify(locked))
  await f.run('revoke', host.connection)
  // The server confirmed first. Only that decision may release the lock.
  const complete = { requestId: 'unb-1', runId: 'wr_3', attemptId: 'wr_3-a1',
    status: 'completed', acceptanceId: 'acc_1', queryId: 'q1', acceptanceProof: locked.acceptanceProof }
  const wrong = await refused('managed-unbind', { ...complete, acceptanceProof: { ...locked.acceptanceProof,
    checks: [{ checkId: 'other', receiptId: 'fake', checkNo: 1 }] } }, 'invalid_decision')
  assert.equal(wrong.settlement, undefined)
  assert.ok((await ok('host-state', undefined, ['--run', 'wr_3', '--json'])).holdReasons.includes('acceptance_locked'))
  const refusedUnbind = await refused('managed-unbind', complete, 'verifier_detached')
  assert.equal(refusedUnbind.settlement, 'incomplete')
  const retry = await child(f.home, ['managed-unbind','--json'], JSON.stringify(complete))
  assert.equal(retry.code, 1)
  assert.equal(retry.stdout, '')
  assert.deepEqual(JSON.parse(retry.stderr), refusedUnbind)
  await refused('managed-unbind', { ...complete, acceptanceId: 'acc_2' }, 'request_conflict')
  await refused('managed-unbind', { ...complete, requestId: 'different' }, 'invalid_decision')
  const state = await ok('host-state', undefined, ['--run', 'wr_3', '--json'])
  assert.equal(state.status, 'revoked')
  assert.equal(state.local.budgetClosed, true)
  assert.equal(state.local.verifierDetached, true)
  assert.deepEqual(state.local.acceptance.map((a: Data) => [a.queryId, a.status, a.acceptanceId]),
    [['q1', 'accepted_unsettled', 'acc_1']])
  assert.ok(state.holdReasons.includes('accepted_unsettled') && !state.holdReasons.includes('acceptance_locked'))
  const blocked = (await ok('host-events', undefined, ['--run', 'wr_3', '--json'])).events.map((e: Data) => e.event)
  assert.deepEqual(blocked.map((e: Data) => [e.kind, e.payload]), [['blocked', { reasonCode: 'verifier_unavailable', retryable: false }]])
  // No new acceptance after the detach, and a retry of the old query is no longer matched.
  assert.equal((await ok('acceptance-lock', query('q1'))).acceptanceProof.matched, false)
  assert.equal((await ok('acceptance-lock', query('q2'))).acceptanceProof.matched, false)
  await refused('acceptance-cancel', { queryId: 'q1', runId: 'wr_3', attemptId: 'wr_3-a1' }, 'acceptance_completed')
  await ack(blocked[0], accepted(blocked[0]))
  assert.ok((await ok('host-state')).runs.some((r: Data) => r.runId === 'wr_3'))
  assert.ok(!(await ok('host-state', undefined, ['--run', 'wr_3', '--json'])).holdReasons.includes('acceptance_locked'))
})

test('verifier commands are forwarded unchanged and refuse cleanly while the verifier is absent', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  await f.connect()
  const calls: unknown[][] = []
  const module = {
    // The clock itself is forwarded, so the command reads the time under its write lock.
    prepareManagedCheck: (db: DatabaseSync, data: unknown, now?: () => number) => {
      calls.push(['prepare', db.isOpen, data, typeof now, typeof now?.()])
      return (data as Data).exhaust ? { ok: false, code: 'budget_exhausted', executionAllowed: false }
        : { ok: true, status: 'prepared', executionAllowed: true }
    },
    finalizeManagedCheck: (_db: DatabaseSync, data: unknown) => {
      calls.push(['finalize', data])
      return { ok: true, receiptId: 'r'.repeat(64), verdict: 'passed' }
    },
    initHostVerifier: (_db: DatabaseSync, data: unknown) => {
      calls.push(['init', data])
      return { ok: true, verifierConnection: 'local' }
    },
  }
  const options = { loadVerifier: async () => module }
  assert.equal((await ok('verify-prepare', { requestId: 'p1' }, ['--json'], options)).executionAllowed, true)
  const exhausted = await refused('verify-prepare', { requestId: 'p2', exhaust: true }, 'budget_exhausted', ['--json'], options)
  assert.equal(exhausted.executionAllowed, false)
  assert.equal((await ok('verify-finalize', { checkId: 'c' }, ['--json'], options)).verdict, 'passed')
  assert.equal((await ok('host-verifier', { verifierAgent: 'check' }, ['init', '--json'], options)).verifierConnection, 'local')
  assert.deepEqual(calls, [['prepare', true, { requestId: 'p1' }, 'function', 'number'],
    ['prepare', true, { requestId: 'p2', exhaust: true }, 'function', 'number'],
    ['finalize', { checkId: 'c' }], ['init', { verifierAgent: 'check' }]])
  await refused('host-verifier', {}, 'invalid_arguments', ['--json'], options)
  await refused('verify-prepare', {}, 'verifier_unavailable', ['--json'], { loadVerifier: async () => ({}) })
  await refused('verify-prepare', {}, 'verifier_unavailable', ['--json'], { loadVerifier: async () => { throw new Error('x') } })
  if (!existsSync(join(import.meta.dirname, '..', '..', 'src', 'verifier.ts')))
    await refused('verify-finalize', {}, 'verifier_unavailable')
})

test('resume moves to a new attempt once, through the real process and its stdin', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  await c.add('one')
  await bind(c.connection, 'one', 'wr_4')
  const decision = await child(f.home, ['managed-decision', '--json'],
    JSON.stringify({ requestId: 'dec-4', runId: 'wr_4', attemptId: 'wr_4-a1', reasonCode: 'external_prerequisite' }))
  assert.equal(decision.code, 0, decision.stderr)
  assert.equal(decision.stderr, '')
  assert.equal(JSON.parse(decision.stdout).status, 'awaiting_decision')
  const [{ event }] = (await ok('host-events', undefined, ['--run', 'wr_4', '--json'])).events
  await ack(event, accepted(event))
  const prior = { attemptId: 'wr_4-a1', decisionRef: 'dr-4', externalEffectsResolved: true, authorityIsolated: true,
    terminationConfirmed: true }
  const input = { requestId: 'res-4', runId: 'wr_4', expectedAttemptId: 'wr_4-a1', newAttemptId: 'wr_4-a2',
    decisionRef: 'dr-4', reason: 'decision_resolved', explicitAck: false, prior }
  // The reason and the explicit acknowledgement must form one of the four allowed pairs.
  await refused('managed-resume', { ...input, requestId: 'res-4x', explicitAck: true }, 'invalid_decision')
  await idle('wr_4')
  const resumed = await child(f.home, ['managed-resume', '--json'], JSON.stringify(input))
  assert.equal(resumed.code, 0, resumed.stderr)
  const first = JSON.parse(resumed.stdout)
  assert.deepEqual([first.status, first.attemptId, first.replayed], ['resumed', 'wr_4-a2', false])
  // A lost answer is replayed, never executed again; a second resume of the old attempt fails CAS.
  const replay = await ok('managed-resume', input)
  assert.deepEqual([replay.status, replay.attemptId, replay.replayed, replay.executionAllowed], ['resumed', 'wr_4-a2', true, false])
  await refused('managed-resume', { ...input, requestId: 'res-4b', newAttemptId: 'wr_4-a3', decisionRef: 'dr-4b',
    prior: { ...prior, decisionRef: 'dr-4b' } }, 'attempt_cas_mismatch')
  const state = await ok('host-state', undefined, ['--run', 'wr_4', '--json'])
  assert.deepEqual([state.status, state.workState.attemptId, state.workState.lastSeq], ['bound', 'wr_4-a2', 0])
  assert.deepEqual(state.local.events.map((s: Data) => [s.attemptId, s.lastSeq, s.ackedThrough]), [['wr_4-a1', 1, 1], ['wr_4-a2', 0, 0]])
  await refused('managed-unbind', { requestId: 'unb-4', runId: 'wr_4', attemptId: 'wr_4-a1', status: 'revoked' }, 'stale_attempt')
  // A late answer for the old attempt's envelope still closes only that envelope.
  assert.equal((await ack(event, duplicate(event))).already, true)
})

test('the real verifier initializes and inspects through the CLI, and binds as a host-only connection', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  await c.add('one')
  const init = await ok('host-verifier', { label: 'verifier', folders: [f.project], verifierAgent: 'check', commands: 'all',
    hours: 24 }, ['init', '--json'])
  assert.equal(init.activated, true)
  assert.equal(init.verifierGeneration, 'legacy:0')
  assert.ok(!/secret|token|private/i.test(Object.keys(init).join(',')))
  const inspected = await ok('host-verifier', { verifierConnection: init.verifierConnection, verifierAgent: 'check',
    connection: c.connection, workerAgent: 'one' }, ['inspect', '--json'])
  assert.deepEqual(inspected, { ok: true, activated: true, verifierGeneration: 'legacy:0', generation: 'legacy:0', workerLive: true })
  await refused('host-verifier', { verifierConnection: c.connection, verifierAgent: 'one' }, 'invalid_input', ['inspect', '--json'])
  const registration = await ok('host-registration')
  assert.deepEqual(registration.verifiers.map((v: Data) => [v.connection, v.agent, v.live]), [[init.verifierConnection, 'check', true]])
  const spec = { v: 1, specRef: 's1', localSpecDigest: 'd'.repeat(64), requiredCheckIds: ['lint'], trustedVerifierRefs: ['v1'] }
  const bound = await bind(c.connection, 'one', 'wr_5', { verifyMode: 'required', verifierConnection: init.verifierConnection,
    verifierAgent: 'check', verifierGeneration: inspected.verifierGeneration, verifierRef: 'v1', specRef: 's1',
    localSpecDigest: spec.localSpecDigest, specHash: digest(spec), requiredCheckIds: ['lint'], trustedVerifierRefs: ['v1'],
    initialCheckCap: 1 })
  assert.equal(bound.remainingChecks, 1)
  // A verifier connection can never serve as the worker of a binding.
  await refused('managed-bind', { requestId: 'bind-v', runId: 'wr_v', attemptId: 'wr_v-a1', connection: init.verifierConnection,
    workerAgent: 'check', generation: 'legacy:0', grantRef: 'g', mode: 'mcp', verifyMode: 'none', deadline,
    initialFollowUps: 0, initialReviewCap: 0, initialCheckCap: 0 }, 'grant_not_live')
  // A malformed preparation reaches the verifier and is refused there, without spending the check.
  await refused('verify-prepare', { requestId: 'prep-1', runId: 'wr_5' }, 'invalid_input')
  const state = await ok('host-state', undefined, ['--run', 'wr_5', '--json'])
  assert.deepEqual(state.workState.remaining, { followUps: 2, checks: 1, reviews: 1 })
  assert.equal(state.local.verifierLive, true)
})

// Real temporary Ilson home and router, the real Pi SDK in a child process and
// the real Node IPC channel. The test plays the Madang PC host: it receives each
// turn, stages a Dot reply, releases it and checks the applied confirmation.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { homePath, openDatabase } from '../../src/state.ts'
import { bindManagedRun, bindingFor, pendingWork, resumeManagedRun } from '../../src/harness/managed-store.ts'
import { lockFile } from '../../src/harness/session-lock.ts'
import { digest } from '../../src/harness/managed-records.ts'
import { internalToolId } from '../../src/managed-pi-dot.ts'
import { engine, until } from './fixture.ts'

const child = fileURLToPath(new URL('./dot-child.fixture.ts', import.meta.url))
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const model = 'openai/gpt-6.2-astra', effort = 'high'
const wait = 30000

// As the Madang host does: one new folder per attempt, holding only its marker.
function peerFolder(root: string, attemptId: string) {
  const dir = join(root, 'peer-' + attemptId)
  mkdirSync(dir)
  writeFileSync(join(dir, 'madang-peer.json'), JSON.stringify({ runId: 'r', attemptId }))
  return realpathSync.native(dir)
}

async function setup(t: TestContext, deadlineMs = 120000) {
  t.after(() => db.close())
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect([])
  await c.add('reader', [])
  const db = openDatabase()
  const privateDir = peerFolder(f.root, 'a')
  const files = readdirSync(f.project).sort().map(name => {
    const data = readFileSync(join(f.project, name))
    return { path: name, bytes: data.length, sha256: sha(data) }
  })
  const bind = { connection: c.connection, workerAgent: 'reader', generation: 'legacy:0', grantRef: 'grant',
    mode: 'pi_bridge', verifyMode: 'none', deadline: Date.now() + deadlineMs, initialFollowUps: 1, initialReviewCap: 0,
    initialCheckCap: 0, runId: 'r', attemptId: 'a', requestId: 'bind' }
  const state = bindManagedRun(db, bind)
  const input = { runId: 'r', attemptId: 'a', grantDigest: state.grantGenerationDigest, connection: c.connection,
    agent: 'reader', generation: 'legacy:0', cwd: f.project, privateDir, modelId: model, effort,
    deadline: bind.deadline, followUps: 1, prompt: 'Report the first line of test.txt.', proposals: false,
    dot: { v: 1, conn: 'conn1', peerRef: 'peer1', files } }
  const binding = () => bindingFor(db, 'r')!
  const pending = () => pendingWork(db, binding(), Date.now())
  const dotRows = () => db.prepare('SELECT attempt_id, state FROM managed_dot_sessions ORDER BY opened_at').all()
    .map(row => ({ ...row }))
  return { f, db, input, binding, pending, dotRows }
}

type Input = Awaited<ReturnType<typeof setup>>['input']
function start(input: Input) {
  const proc = spawn(process.execPath, ['--no-warnings', child], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'], serialization: 'json', windowsHide: true, env: process.env })
  const messages: any[] = [], lines: any[] = []
  let stderr = '', taken = 0, out = ''
  proc.on('message', m => messages.push(m))
  proc.stdout!.setEncoding('utf8').on('data', chunk => {
    out += chunk
    for (let i; (i = out.indexOf('\n')) >= 0; out = out.slice(i + 1)) lines.push(JSON.parse(out.slice(0, i)))
  })
  proc.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  // Not 'close': Node 24 on Windows may skip it after an IPC disconnect. Wait for
  // 'exit' and then for stdout to drain, as the Madang host does.
  const drained = new Promise<void>(resolve => proc.stdout!.once('end', resolve))
  const exit = new Promise<number | null>(resolve => proc.once('exit', code => {
    const late = setTimeout(() => resolve(code), 2000)
    void drained.then(() => { clearTimeout(late); resolve(code) })
  }))
  proc.stdin!.write(JSON.stringify(input) + '\n')
  const ids = { v: 1, conn: input.dot.conn, runId: input.runId, attemptId: input.attemptId }
  async function next(type?: string) {
    await until(() => messages.length > taken, wait)
    const m = messages[taken++]
    if (type) assert.equal(m.type, type, JSON.stringify(m) + stderr)
    return m
  }
  function stage(turn: any, reply: unknown, extra: Record<string, unknown> = {}) {
    const text = JSON.stringify({ id: turn.packetId, acceptedModel: model, acceptedProfile: effort, reply,
      ...(Array.isArray(reply) && { progress: 'Reading the file.' }) })
    const calls = Array.isArray(reply) ? reply.length : 0
    const action = extra.action ?? (calls ? 'execute' : 'text')
    const message = { ...ids, type: 'stage', step: turn.step, packetId: turn.packetId, slotId: turn.slotId,
      resultId: 'res' + turn.step, resultHash: sha(text), reply: text,
      readCaps: action === 'execute' ? Array.from({ length: calls }, (_, i) =>
        ({ toolCallId: internalToolId(input.attemptId, turn.step, i), answerBytes: 6000 })) : [],
      action, callDeadlineAt: Date.now() + 20000, finalOnly: false, callsLeft: 4, ...extra }
    proc.send(message)
    return message
  }
  function release(stage: any, staged: any) {
    proc.send({ ...ids, type: 'release', step: stage.step, packetId: stage.packetId, slotId: stage.slotId,
      resultId: stage.resultId, resultHash: stage.resultHash, readCapsHash: staged.readCapsHash, action: stage.action,
      finalOnly: stage.finalOnly, callsLeft: stage.callsLeft })
  }
  // One full stage/release round. Returns the applied confirmation.
  async function round(turn: any, reply: unknown, extra: Record<string, unknown> = {}) {
    const s = stage(turn, reply, extra)
    const staged = await next('staged')
    assert.equal(staged.readCapsHash, digest(s.readCaps))
    release(s, staged)
    const applied = await next('applied')
    assert.deepEqual([applied.slotId, applied.resultHash, applied.action, applied.callsLeft],
      [s.slotId, s.resultHash, s.action, s.callsLeft])
    return applied
  }
  return { proc, messages, lines, exit, next, stage, release, round, stderr: () => stderr }
}

const final = (body: string, state = 'DONE') => JSON.stringify({ state, body })
const read = (id: string, args: object) => ({ type: 'toolCall', id, name: 'pc_read', arguments: args })

test('a deadline beyond one Node timer interval still permits a completed turn', async t => {
  const { input } = await setup(t, 30 * 86400000)
  const c = start(input)
  try {
    await until(() => c.messages.length > 0 || c.proc.exitCode !== null, wait)
    assert.equal(c.messages[0]?.type, 'turn', c.stderr())
    const turn = await c.next('turn')
    await c.round(turn, final('Long deadline accepted.'))
    assert.equal((await c.next('closed')).reasonCode, 'done')
    assert.equal(await c.exit, 0, c.stderr())
    assert.equal(c.lines.at(-1)?.ok, true)
  } finally {
    if (c.proc.exitCode === null && c.proc.signalCode === null) { c.proc.kill(); await c.exit }
  }
})

test('a dot session stages, applies before tools and the next turn, and closes clean', async t => {
  const { f, input, pending, dotRows, db, binding } = await setup(t)
  const c = start(input)
  const turn0 = await c.next('turn')
  assert.equal(turn0.step, 0)
  assert.equal(turn0.packet.requestedModel, model)
  assert.equal(turn0.packet.model, 'gpt-6.2-astra')
  assert.equal(turn0.packet.keep, 0)
  assert.match(JSON.stringify(turn0.packet.messages), /first line of test\.txt/)
  assert.equal(turn0.packet.parts.some((p: any) => p.kind === 'tools' && p.text.includes('pc_read')), true)
  // The live session is visible to the state inquiry.
  assert.equal(pending().exchangePending, true)
  const state = await f.list('host-state', '--run', 'r')
  assert.equal(state.workState.exchangePending, true)
  assert(state.holdReasons.includes('exchange_pending'))
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'open' }])
  assert.equal(binding().exchange_connection, null)
  assert.equal(binding().session_attempt, 'a')
  // Two reads; the SDK's toolCallId reaches the reads module through the executor.
  const s0 = c.stage(turn0, [read('x', { path: 'test.txt' }), read('y', { path: 'stall.txt', limit: '1' })])
  const staged0 = await c.next('staged')
  await new Promise(resolve => setTimeout(resolve, 300))
  // Held, not run: no tool call, no progress before release.
  assert.equal(db.prepare('SELECT count(*) n FROM managed_dot_calls').get()!.n, 0)
  assert.deepEqual(c.lines, [])
  c.release(s0, staged0)
  await c.next('applied')
  const turn1 = await c.next('turn')
  assert.equal(c.lines.length, 1)
  assert.deepEqual(c.lines[0], { note: 'Reading the file.', step: 0, packetId: turn0.packetId })
  assert.equal(turn1.step, 1)
  assert.equal(turn1.packet.base, turn0.packetId)
  const results = turn1.packet.messages.filter((m: any) => m.role === 'toolResult')
  assert.deepEqual(results.map((m: any) => [m.toolCallId, m.isError]),
    [[internalToolId('a', 0, 0), false], [internalToolId('a', 0, 1), false]])
  assert.match(JSON.stringify(results[0]), /original/)
  assert.equal(db.prepare('SELECT count(*) n FROM managed_dot_calls WHERE attempt_id=?').get('a')!.n, 2)
  await c.round(turn1, final('The first line is "original".'))
  await c.next('closed').then(m => assert.deepEqual([m.reasonCode, m.lastStep], ['done', 1]))
  assert.equal(await c.exit, 0, c.stderr())
  const result = c.lines.at(-1)
  assert.deepEqual(result, { ok: true, runId: 'r', attemptId: 'a', acceptedModel: model, acceptedProfile: effort,
    result: { state: 'DONE', body: 'The first line is "original".' } })
  assert.equal(pending().exchangePending, false)
  const after = await f.list('host-state', '--run', 'r')
  assert.equal(after.workState.exchangePending, false)
  assert(!after.holdReasons.includes('exchange_pending'))
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'closed' }])
  assert(!existsSync(lockFile(homePath(), 'r')))
})

test('one invalid call rejects the batch before any read and ends the session clean', async t => {
  const { input, pending, dotRows, db, binding } = await setup(t)
  const c = start(input)
  const turn0 = await c.next('turn')
  c.stage(turn0, [read('x', { path: 'test.txt' }), read('y', { path: 'test.txt', offset: 'abc' })])
  const rejected = await c.next('stageRejected')
  assert.equal(rejected.reasonCode, 'invalid_call')
  await c.next('closed').then(m => assert.equal(m.reasonCode, 'invalid_call'))
  // A known stop with nothing in flight: an explicit reason, exit 0, not uncertain.
  assert.equal(await c.exit, 0, c.stderr())
  assert.deepEqual(c.lines, [{ ok: false, reasonCode: 'invalid_call' }])
  assert.equal(db.prepare('SELECT count(*) n FROM managed_dot_calls').get()!.n, 0)
  assert.equal(pending().exchangePending, false)
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'aborted' }])
  assert.equal(binding().status, 'interrupted')
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets WHERE run_id=?').get('r')!.uncertain, 0)
})

test('a budget refusal runs nothing; a final-only invalid answer ends without charging a follow-up', async t => {
  const { input, pending, dotRows, db, binding } = await setup(t)
  const c = start(input)
  const turn0 = await c.next('turn')
  await c.round(turn0, [read('x', { path: 'test.txt' })], { action: 'not_executed' })
  const turn1 = await c.next('turn')
  const result = turn1.packet.messages.find((m: any) => m.role === 'toolResult')
  assert.equal(result.isError, true)
  assert.match(JSON.stringify(result), /budget_exhausted/)
  assert.equal(db.prepare('SELECT count(*) n FROM managed_dot_calls').get()!.n, 0)
  // The last call: the inner answer is malformed, so there is no candidate and no further call.
  await c.round(turn1, 'not a final json', { finalOnly: true, callsLeft: 0 })
  await c.next('closed').then(m => assert.deepEqual([m.reasonCode, m.lastStep], ['final_invalid', 1]))
  assert.equal(await c.exit, 0, c.stderr())
  assert.deepEqual(c.lines.at(-1), { ok: false, reasonCode: 'final_invalid' })
  assert.equal(binding().status, 'interrupted')
  assert(!c.messages.some(m => m.type === 'turn' && m.step === 2))
  assert.equal(db.prepare('SELECT follow_ups_used n FROM managed_budgets WHERE run_id=?').get('r')!.n, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='budget_exhausted'").get()!.n, 0)
  assert.equal(pending().exchangePending, false)
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'aborted' }])
})

test('a killed session stays pending until a restart under the run lock recovers it', async t => {
  const { db, input, pending, dotRows } = await setup(t)
  const c = start(input)
  const turn0 = await c.next('turn')
  c.stage(turn0, [read('x', { path: 'test.txt' })])
  await c.next('staged')
  c.proc.kill('SIGKILL')
  await c.exit
  assert.equal(pending().exchangePending, true)
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'open' }])
  const unclosed = () => db.prepare('SELECT count(*) n FROM managed_dot_reads WHERE closed=0').get()!.n
  assert.equal(unclosed(), 1)
  const again = start({ ...input, dot: { ...input.dot, conn: 'conn2' } })
  assert.equal(await again.exit, 1)
  assert.match(again.stderr(), /crash_recovered_uncertain/)
  assert(!again.messages.some(m => m.type === 'turn'))
  assert.equal(pending().exchangePending, false)
  // Closed together with the session, and the run itself stays recorded as uncertain.
  assert.equal(unclosed(), 0)
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets').get()!.uncertain, 1)
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'aborted' }])
})

test('an approved new attempt starts a fresh session in its own folder without earlier history', async t => {
  const { f, input, pending, dotRows, db, binding } = await setup(t)
  const first = start(input)
  const turn0 = await first.next('turn')
  // The first attempt reads a file and asks; both stay in its own history only.
  await first.round(turn0, [read('x', { path: 'test.txt' })])
  const turn1 = await first.next('turn')
  assert.match(JSON.stringify(turn1.packet.messages), /original/)
  await first.round(turn1, final('Which column?', 'QUESTION'))
  assert.equal(await first.exit, 0, first.stderr())
  assert.equal(first.lines.at(-1).result.state, 'QUESTION')
  assert.equal(pending().exchangePending, false)
  const oldFile = binding().session_file!
  const oldHistory = readFileSync(join(input.privateDir, oldFile))
  const before = () => ({ ...binding() })
  const prior = { attemptId: 'a', decisionRef: 'd', externalEffectsResolved: true, authorityIsolated: true, terminationConfirmed: true }
  resumeManagedRun(db, { runId: 'r', expectedAttemptId: 'a', newAttemptId: 'b', requestId: 'resume',
    decisionRef: 'd', reason: 'decision_resolved', explicitAck: false, prior })
  // The host sends the original instruction and the answer it received, in a new folder.
  const next = { ...input, attemptId: 'b', privateDir: peerFolder(f.root, 'b'),
    prompt: 'Report the first line of test.txt.\n\nAnswer to your question: Column B.', dot: { ...input.dot, conn: 'conn3' } }
  const refused = async (launch: Input, code: string | undefined) => {
    const state = before()
    const c = start(launch)
    if (code) {
      assert.equal(await c.exit, 0, c.stderr())
      assert.deepEqual(c.lines, [{ ok: false, reasonCode: code }])
    } else assert.equal(await c.exit, 1)
    assert(!c.messages.some(m => m.type === 'turn'))
    assert.deepEqual(before(), state)
    assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'closed' }])
  }
  // The previous attempt's folder, a folder holding session history, another policy,
  // and an attempt nobody approved are all refused before any turn.
  await refused({ ...next, privateDir: input.privateDir }, 'private_dir_mismatch')
  const stale = peerFolder(f.root, 'stale')
  writeFileSync(join(stale, oldFile), oldHistory)
  await refused({ ...next, privateDir: stale }, 'private_dir_mismatch')
  await refused({ ...next, privateDir: f.project }, 'private_dir_mismatch')
  await refused({ ...next, dot: { ...next.dot, peerRef: 'peer2' } }, 'authority_lost')
  await refused({ ...next, attemptId: 'c' }, undefined)
  const same = start(next)
  const resumed = await same.next('turn')
  assert.deepEqual([resumed.step, resumed.packet.keep, resumed.packet.base], [0, 0, undefined])
  const text = JSON.stringify(resumed.packet.messages)
  assert.match(text, /first line of test\.txt/)
  assert.match(text, /Column B/)
  // Nothing of the first session: no question, no tool call, no tool result, no file content.
  assert.doesNotMatch(text, /Which column|original/)
  assert.deepEqual(resumed.packet.messages.map((m: any) => m.role), ['user'])
  await same.round(resumed, final('Column B totals 4.'))
  assert.equal(await same.exit, 0, same.stderr())
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'closed' }, { attempt_id: 'b', state: 'closed' }])
  assert.equal(binding().session_dir_real, next.privateDir)
  assert.equal(binding().session_attempt, 'b')
  assert.notEqual(binding().session_file, oldFile)
  assert(existsSync(join(next.privateDir, binding().session_file!)))
  assert.deepEqual(readFileSync(join(input.privateDir, oldFile)), oldHistory)
  // The run budget is one, shared across attempts: the resume charged nothing.
  assert.equal(db.prepare('SELECT follow_ups_used n FROM managed_budgets WHERE run_id=?').get('r')!.n, 0)
  // The same attempt cannot run again.
  const again = start({ ...next, dot: { ...next.dot, conn: 'conn4' } })
  assert.equal(await again.exit, 1)
  assert(!again.messages.some(m => m.type === 'turn'))
})

for (const [name, act, code] of [
  ['a cancel of the staged reply', 'cancel', 'cancelled'],
  ['a variant release', 'variant', 'protocol_violation'],
  ['a lost channel', 'disconnect', 'channel_closed'],
  ['a read cap that cannot hold one page', 'caps', 'read_caps_unfit'],
  ['an unlisted path', 'unlisted', 'permission_denied'],
] as const) test(name + ' runs no read and closes the session', async t => {
  const { input, pending, dotRows, db, binding } = await setup(t)
  const c = start(input)
  const turn0 = await c.next('turn')
  const args = { path: act === 'unlisted' ? 'other.txt' : 'test.txt' }
  const s = c.stage(turn0, [read('x', args)], act === 'caps' ? { readCaps: [{ toolCallId: internalToolId('a', 0, 0), answerBytes: 40 }] } : {})
  if (act === 'caps' || act === 'unlisted') {
    assert.equal((await c.next('stageRejected')).reasonCode, code)
  } else {
    const staged = await c.next('staged')
    if (act === 'cancel') c.proc.send({ v: 1, type: 'cancel', conn: 'conn1', runId: 'r', attemptId: 'a', step: 0,
      packetId: turn0.packetId, slotId: turn0.slotId, reasonCode: 'lead_cancelled' })
    if (act === 'variant') c.release({ ...s, callsLeft: 3 }, staged)
    if (act === 'disconnect') c.proc.disconnect()
  }
  if (act !== 'disconnect') assert.equal((await c.next('closed')).reasonCode, code)
  assert.equal(await c.exit, 0, c.stderr())
  assert(!c.messages.some(m => m.type === 'applied'))
  assert.deepEqual(c.lines, [{ ok: false, reasonCode: code }])
  assert.equal(db.prepare('SELECT count(*) n FROM managed_dot_calls').get()!.n, 0)
  assert.equal(pending().exchangePending, false)
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'aborted' }])
  assert.equal(binding().status, 'interrupted')
})

test('a listed file that changed before the first turn stops clean with a public code', async t => {
  const { f, input, pending, dotRows, db, binding } = await setup(t)
  appendFileSync(join(f.project, 'test.txt'), 'changed')
  const c = start(input)
  assert.equal(await c.exit, 0, c.stderr())
  // Only the code goes out: no path, message or token.
  assert.deepEqual(c.lines, [{ ok: false, reasonCode: 'dot_files_changed' }])
  assert(!c.messages.some(m => m.type === 'turn'))
  assert.equal(db.prepare('SELECT count(*) n FROM managed_dot_calls').get()!.n, 0)
  assert.equal(pending().exchangePending, false)
  assert.deepEqual(dotRows(), [{ attempt_id: 'a', state: 'aborted' }])
  assert.equal(binding().status, 'interrupted')
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets WHERE run_id=?').get('r')!.uncertain, 0)
})

test('a revoked worker grant before the session opens stops clean as authority_lost', async t => {
  const { input, dotRows, binding } = await setup(t)
  const c = start({ ...input, cwd: input.cwd + '-elsewhere' })
  assert.equal(await c.exit, 0, c.stderr())
  assert.deepEqual(c.lines, [{ ok: false, reasonCode: 'authority_lost' }])
  assert(!c.messages.some(m => m.type === 'turn'))
  assert.deepEqual(dotRows(), [])
  assert.equal(binding().status, 'bound')
})

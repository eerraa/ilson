import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openDatabase } from '../../src/state.ts'
import { bindManagedRun, bindingFor, pendingWork, resumeManagedRun } from '../../src/harness/managed-store.ts'
import { runManagedHost } from '../../src/managed-pi-host.ts'
import { managedRpc } from '../../src/harness/managed-pi-rpc.ts'
import { engine, until } from './fixture.ts'

async function setup(t: TestContext, deadlineMs = 90000) {
  t.after(() => db.close())
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect([])
  await c.add('reader', [])
  const db = openDatabase()
  const privateDir = join(f.root, 'private')
  mkdirSync(privateDir)
  async function box(agent: string) {
    const root = join(f.root, agent)
    mkdirSync(root)
    await f.issue('--folder', root, '--write')
    const { id, label } = (await f.list('connections')).at(-1)
    await f.run('grant', 'add', label, agent, '--folder', root, '--write')
    return { connection: id, agent, root, generation: 'grant:0' }
  }
  const bind = { connection: c.connection, workerAgent: 'reader', generation: 'grant:0', grantRef: 'grant',
    mode: 'pi_bridge', verifyMode: 'none', deadline: Date.now() + deadlineMs, initialFollowUps: 1, initialReviewCap: 0,
    initialCheckCap: 0, runId: 'r', attemptId: 'a', requestId: 'bind' }
  const state = bindManagedRun(db, bind)
  const input = { runId: 'r', attemptId: 'a', grantDigest: state.grantGenerationDigest,
    connection: c.connection, agent: 'reader', generation: 'grant:0', cwd: f.project, privateDir,
    box: await box('first'), modelId: 'openai/gpt-6.2-astra', effort: 'high', deadline: bind.deadline, followUps: 1,
    prompt: 'Review the text.', proposals: false }
  const controller = new AbortController()
  const notes: string[] = []
  const start = (config = input) => {
    const promise = runManagedHost(config, controller.signal, text => notes.push(text))
    promise.catch(() => {})
    return promise
  }
  const packet = async (config = input, step = 0) => {
    const path = join(config.box.root, 'turn-' + step + '.json')
    await until(() => existsSync(path))
    const turn = JSON.parse(readFileSync(path, 'utf8'))
    return { turn, send: (reply: unknown, more = {}) => writeFileSync(join(config.box.root, 'reply-' + step + '.json'),
      JSON.stringify({ id: turn.id, acceptedModel: config.modelId, acceptedProfile: config.effort, reply, ...more }), { flag: 'wx' }) }
  }
  const binding = () => bindingFor(db, 'r')!
  const pending = () => pendingWork(db, binding(), Date.now())
  return { db, input, start, packet, controller, notes, binding, pending, box }
}

test('profile mismatch stops before progress or tool dispatch and cannot replay the attempt', async t => {
  const { db, input, start, packet, notes, binding, pending } = await setup(t)
  await assert.rejects(start({ ...input, box: { ...input.box, generation: 'grant:1' } }), /Invalid exchange/)
  assert(!existsSync(join(input.box.root, 'turn-0.json')))
  const flow = start()
  const first = await packet()
  first.send([{ type: 'toolCall', id: 'x', name: 'pc_read', arguments: { path: 'test.txt' } }],
    { acceptedProfile: 'medium', progress: 'must not be delivered' })
  await assert.rejects(flow)
  assert.deepEqual(notes, [])
  assert.equal(binding().status, 'uncertain')
  assert.equal(pending().exchangePending, false)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM managed_pi_rpc').get()!.n, 0)
  await assert.rejects(start())
  assert(!existsSync(join(input.box.root, 'turn-1.json')))
})

test('cancelling a wait retires just its exchange and cannot turn a late reply into a result', async t => {
  const { start, packet, controller, pending, binding, notes } = await setup(t)
  const flow = start()
  const first = await packet()
  controller.abort()
  await assert.rejects(flow)
  first.send(JSON.stringify({ state: 'DONE', body: 'too late' }))
  assert.equal(pending().exchangePending, false)
  assert.equal(binding().status, 'uncertain')
  assert.deepEqual(notes, [])
})

test('managed Pi list agrees with the original fields in its live read replies', async t => {
  const { start, packet, input, db } = await setup(t)
  const path = 'test.txt'
  writeFileSync(join(input.cwd, path), 'needle one\nneedle two')
  const flow = start()
  const initial = await packet()
  const rpc = managedRpc(db, 'r', 'a', new AbortController().signal)
  try {
    const { tools } = await rpc('tools/list', {}) as { tools: { name: string, description: string }[] }
    assert.deepEqual(tools.map(t => t.name), ['pc_read', 'pc_glob', 'pc_grep'])
    assert.doesNotMatch(tools.find(t => t.name === 'pc_read')!.description, /omit partialLine/)
    const grep = tools.find(t => t.name === 'pc_grep')!
    assert.doesNotMatch(grep.description, /hits:\[/)
    assert.match(grep.description, /matches give path and 1-based/)
    async function call(name: string, args: object) {
      const r = await rpc('tools/call', { name, arguments: { agent: 'reader', ...args } })
      assert.equal(r.isError, false)
      return JSON.parse(r.content[0].text)
    }
    const page = await call('pc_read', { path })
    assert.equal(page.partialLine, false)
    assert.equal(page.text, 'needle one\nneedle two')
    const hits = await call('pc_grep', { path, pattern: 'needle' })
    assert.deepEqual(hits.matches, ['needle one', 'needle two'].map((text, i) => ({ path, line: i + 1, text })))
  } finally {
    initial.send(JSON.stringify({ state: 'DONE', body: 'reviewed' }))
    await flow
  }
})

// The entry Madang starts. Node fires a timer beyond 2^31-1 ms at once, which would cancel this run before its first turn.
test('the host child completes a run whose deadline lies beyond one Node timer', async t => {
  const { input, packet } = await setup(t, 30 * 86400000)
  const entry = join(import.meta.dirname, '../../src/host-child.ts')
  const child = spawn(process.execPath, ['--no-warnings', entry, 'pi'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const ended = new Promise<number | null>(resolve => child.once('close', resolve))
  let out = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  try {
    child.stdin.write(JSON.stringify(input) + '\n')
    const first = await packet()
    first.send([{ type: 'toolCall', id: 'x', name: 'pc_read', arguments: { path: 'test.txt' } }], { progress: 'Reading the file.' })
    const second = await packet(input, 1)
    assert.match(JSON.stringify(second.turn.messages), /original/)
    second.send(JSON.stringify({ state: 'DONE', body: 'reviewed' }))
    assert.equal(await ended, 0)
    assert.deepEqual(out.trim().split('\n').map(line => JSON.parse(line)), [{ note: 'Reading the file.' },
      { ok: true, runId: 'r', attemptId: 'a', acceptedModel: input.modelId, acceptedProfile: input.effort,
        result: { state: 'DONE', body: 'reviewed' } }])
  } finally {
    child.kill()
    await ended
  }
})

test('question and explicit rebind preserve history on a new exchange with no writable tools', async t => {
  const { start, packet, input, db, binding, box, pending } = await setup(t)
  const first = start()
  const initial = await packet()
  const rpc = managedRpc(db, 'r', 'a', new AbortController().signal)
  await assert.rejects(rpc('tools/call', { name: 'pc_write', arguments: { agent: 'reader' } }))
  await assert.rejects(rpc('tools/call', { name: 'pc_read', arguments: { agent: 'someone', path: 'test.txt' } }))
  initial.send(JSON.stringify({ state: 'QUESTION', body: 'Which column?' }))
  assert.equal((await first).result.state, 'QUESTION')
  assert.equal(pending().exchangePending, false)
  const session = binding().session_file
  const prior = { attemptId: 'a', decisionRef: 'd', externalEffectsResolved: true, authorityIsolated: true, terminationConfirmed: true }
  resumeManagedRun(db, { runId: 'r', expectedAttemptId: 'a', newAttemptId: 'b', requestId: 'resume',
    decisionRef: 'd', reason: 'decision_resolved', explicitAck: false, prior })
  const next = { ...input, attemptId: 'b', box: await box('second'), prompt: 'Column B.' }
  const second = start(next)
  const resumed = await packet(next)
  const messages = JSON.stringify(resumed.turn.messages)
  assert.match(messages, /Which column/)
  assert.match(messages, /Column B/)
  resumed.send(JSON.stringify({ state: 'DONE', body: 'invalid proposal', operation: { kind: 'edit' } }))
  const retry = await packet(next, 1)
  assert.match(JSON.stringify(retry.turn.messages), /invalid_final_json/)
  retry.send(JSON.stringify({ state: 'DONE', body: 'reviewed' }))
  assert.deepEqual((await second).result, { state: 'DONE', body: 'reviewed' })
  assert.equal(binding().session_file, session)
  assert.equal(pending().exchangePending, false)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM managed_pi_rpc').get()!.n, 0)
})

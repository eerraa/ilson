import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openDatabase } from '../../src/state.ts'
import { bindManagedRun, bindingFor, pendingWork, resumeManagedRun } from '../../src/harness/managed-store.ts'
import { runManagedHost } from '../../src/managed-pi-host.ts'
import { managedRpc } from '../../src/harness/managed-pi-rpc.ts'
import { engine, until } from './fixture.ts'

async function setup(t: TestContext) {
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
    return { connection: id, agent, root, generation: 'legacy:0' }
  }
  const bind = { connection: c.connection, workerAgent: 'reader', generation: 'legacy:0', grantRef: 'grant',
    mode: 'pi_bridge', verifyMode: 'none', deadline: Date.now() + 90000, initialFollowUps: 1, initialReviewCap: 0,
    initialCheckCap: 0, runId: 'r', attemptId: 'a', requestId: 'bind' }
  const state = bindManagedRun(db, bind)
  const input = { runId: 'r', attemptId: 'a', grantDigest: state.grantGenerationDigest,
    connection: c.connection, agent: 'reader', generation: 'legacy:0', cwd: f.project, privateDir,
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
  await assert.rejects(start({ ...input, box: { ...input.box, generation: 'legacy:1' } }), /Invalid exchange/)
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

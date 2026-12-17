import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { composeHarness as compose, discoveryGuide, efforts, verificationGuide } from '../../src/effort.ts'
import { engine } from './fixture.ts'

test('seven Astra selections, independent caller permission and model catalog', () => {
  const requests = ['low', 'medium', 'high', 'xhigh', 'max', 'xhigh', 'disabled']
  assert.equal(compose({}).state.selected, 'low')
  efforts.forEach((effort, index) => {
    const { state, instructions } = compose({ effort, allowDelegation: true })
    assert.equal(state.selected, effort)
    assert.equal(state.active, requests[index])
    assert.equal(state.request, state.active)
    assert.equal(state.delegation, effort === 'ultra' ? 'proactive' : 'explicit')
    assert.equal(instructions.includes(verificationGuide), true)
    assert.equal(instructions.some(x => x.includes('first pass')), effort === 'persistent')
    assert.equal(compose({ effort }).state.delegation, 'none')
  })
  assert.equal(compose({ effort: 'ultra', multiAgentEffort: 'high' }).state.active, 'high')
  const available = ['medium', 'high']
  assert.equal(compose({ effort: 'max', available }).state.selected, 'high')
  assert.equal(compose({ effort: 'ultra', available, modelDefault: 'medium' }).state.selected, 'medium')
  assert.throws(() => compose({ effort: 'low', available, modelDefault: 'high' }))
  assert.throws(() => compose({ event: 'child' }))
  assert.throws(() => compose({ previous: {} }))
})

test('trusted layers honor explicit, saved and model defaults and a full collaboration preset', () => {
  const base = { model: 'model', saved: 'saved', explicit: 'explicit' }
  const preset = { mode: 'plan', effort: 'high', instructions: 'preset' }
  const result = compose({ base, collaboration: preset, effort: 'ultra', mode: 'default',
    role: 'reviewer', review: 'inspect', approval: 'read-only', delegationGuide: 'custom', allowDelegation: true })
  assert.equal(result.state.selected, 'high')
  assert.equal(result.state.mode, 'plan')
  assert.equal(result.instructions[0], 'explicit')
  assert.deepEqual(result.instructions.slice(3), ['preset', 'reviewer', 'read-only', 'inspect', 'Do not delegate.'])
  assert.equal(compose({ base: { saved: 'saved', model: 'model' } }).instructions[0], 'saved')
  assert.equal(compose({ base: { model: 'model' } }).instructions[0], 'model')
  assert.ok(compose({ effort: 'persistent', persistentGuide: 'custom' }).instructions.includes('custom'))
  assert.ok(compose({ effort: 'ultra', allowDelegation: true, delegationGuide: 'custom' }).instructions.includes('custom'))
})

test('transitions emit only changes, repin when context resets and retire guidance once', () => {
  const start = compose({ effort: 'high', allowDelegation: true })
  const step = compose({ previous: start.state, effort: 'max', allowDelegation: true, pinRequest: true })
  assert.deepEqual(step.instructions, [])
  assert.equal(step.state.request, 'high')
  assert.deepEqual(step.configurationUpdate, { reasoning: { effort: 'max' } })
  const ultra = compose({ previous: step.state, effort: 'ultra', allowDelegation: true, pinRequest: true })
  assert.equal(ultra.instructions.length, 1)
  assert.match(ultra.instructions[0]!, /parallel/)
  const persistent = compose({ previous: ultra.state, effort: 'persistent', allowDelegation: true })
  assert.match(persistent.instructions.join(' '), /explicitly/)
  assert.equal(persistent.state.request, 'disabled')
  for (const event of ['compact', 'resume']) {
    const restored = compose({ previous: persistent.state, event, pinRequest: true, effort: 'low' })
    assert.equal(restored.state.request, 'low')
    assert.equal(restored.configurationUpdate, undefined)
    assert.match(restored.instructions.join(' '), /receipts/)
  }
  const low = compose({ previous: persistent.state, effort: 'low' })
  assert.match(low.instructions.join(' '), /End persistent/)
  assert.deepEqual(compose({ previous: low.state }).instructions, [])
  const off = compose({ previous: persistent.state }, false)
  assert.equal(off.deadline, undefined)
  assert.equal(off.next, 'host')
  assert.equal(off.instructions.length, 1)
  assert.deepEqual(compose({ previous: off.state }, false).instructions, [])
  assert.ok(compose({ previous: off.state }).instructions.includes(verificationGuide))
})

test('planning window renews at twelve hours and does not grant time to children or restricted hosts', () => {
  const half = 43200000
  const { state } = compose({ effort: 'persistent' }, true, 1)
  const step = { previous: state, event: 'step' }
  assert.equal(compose(step, true, half).deadline, 1 + 2 * half)
  assert.equal(compose(step, true, half + 1).deadline, 1 + 3 * half)
  assert.equal(compose({ previous: state }, true, 10).refreshAt, half + 10)
  assert.equal(compose({ previous: state, restricted: true }).deadline, undefined)
  const child = compose({ previous: state, event: 'child', allowDelegation: true })
  assert.equal(child.deadline, undefined)
  assert.equal(compose({ previous: child.state, restricted: false }).deadline, undefined)
  const scope = { previous: state, event: 'child', childDefault: 'high' }
  assert.equal(compose(scope).state.selected, 'high')
  assert.equal(compose({ ...scope, effort: 'low' }).state.selected, 'low')
  assert.equal(compose({ ...scope, effort: 'low', roleEffort: 'max' }).state.selected, 'max')
  const plan = compose({ effort: 'ultra', mode: 'plan', allowDelegation: true })
  assert.equal(plan.state.selected, 'medium')
  assert.equal(plan.state.delegation, 'none')
  assert.match(plan.instructions.join(' '), /without making changes/)
})

test('trusted completion verdicts stop or continue the host without a fixed retry count', () => {
  assert.equal(compose({ goal: 'active' }).next, 'continue')
  assert.equal(compose({ goal: 'active', completion: 'verified' }).next, 'finish')
  assert.equal(compose({ goal: 'complete', completion: 'missing' }).next, 'continue')
  const blocked = compose({ goal: 'blocked', completion: 'missing' })
  assert.equal(blocked.next, 'blocked')
  assert.doesNotMatch(blocked.instructions.join(' '), /Resolve gaps/)
})

test('profiles are per connection, survive a global pause, and ignore request metadata', async t => {
  const f = await engine(t)
  const a = await f.connect(), b = await f.connect()
  const profile = (...args: string[]) => f.list('harness', 'profile', a.connection, ...args)
  const list = () => a.rpc('tools/list', { _meta: { effort: 'persistent', connection: b.connection } })
  const base = await b.rpc('tools/list', {})
  for (const effort of efforts) {
    assert.equal((await profile(effort)).effort, effort)
    const reply = await list()
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 20279)
    assert.equal(reply.tools.length, 8)
    const guide = discoveryGuide(effort)
    assert.equal(reply.tools.filter((tool: {description: string}) => tool.description.endsWith(guide)).length, 1)
    assert.deepEqual(await b.rpc('tools/list', {}), base)
  }
  await assert.rejects(profile('invalid'))
  assert.equal((await profile()).effort, 'persistent')
  await f.list('harness', 'off')
  assert.ok(!JSON.stringify(await list()).includes(verificationGuide))
  await f.list('harness', 'on')
  assert.ok(JSON.stringify(await list()).includes(discoveryGuide('persistent')))
  assert.equal((await profile('default')).effort, null)
  assert.deepEqual(await list(), base)
  await profile('ultra')
  await f.run('revoke', a.connection)
  await assert.rejects(profile('low'))
  assert.deepEqual(await b.rpc('tools/list', {}), base)
})

test('compose CLI respects owner setting and rejects malformed or oversized input without echo', async t => {
  const f = await engine(t)
  const run = (input: string) => spawnSync(process.execPath,
    [join(import.meta.dirname, '../../src/cli.ts'), 'harness', 'compose', '--json'],
    { input, windowsHide: true, encoding: 'utf8' })
  assert.equal(JSON.parse(run('{"effort":"ultra"}').stdout).state.active, 'xhigh')
  for (const input of ['{"private":0}', 'private', ' '.repeat(8192) + '{}']) {
    const result = run(input)
    assert.equal(result.status, 1)
    assert.equal(result.stderr.trim(), 'Invalid harness settings')
  }
  await f.list('harness', 'off')
  assert.deepEqual(JSON.parse(run('{"effort":"persistent"}').stdout).instructions, [])
})

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { maxWaitSeconds, schemas } from '../../src/worker/protocol.ts'
import { node } from '../worker/fixture.ts'
import { engine, long, read, until } from './fixture.ts'

test('one real command wakes both direct waits and a script after more than 30 seconds', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('waiter')
  await a.ok('pc_read', read)
  const command = node('real', 'require("fs").writeFileSync("ready","");setTimeout(()=>console.log("done"),32000)')
  const started = a.ok('pc_exec', { ...command, waitSeconds: 45 })
  await until(() => existsSync(join(f.project, 'ready')))
  const begin = performance.now()
  const query = a.ok('pc_job', { op: 'real', waitSeconds: 200 })
  const script = a.ok('pc_code', { script: 'return await tools.pc_job({op:"real",waitSeconds:60})' })
  await until(() => a.worker()?.calls.size === 3)
  const budgets = [...a.worker()!.calls.values()].map(c => c.deadline - c.arrival)
  assert.deepEqual(budgets.sort((a, b) => a - b), [50000, 100000, 105000])
  const [end, job, inner] = await Promise.all([started, query, script])
  assert.ok(performance.now() - begin > 30000)
  assert.equal(end.status, 'exited')
  assert.equal(end.output.trim(), 'done')
  assert.deepEqual(job, end)
  // The direct reply leaves out what an exited job no longer needs. A script gets the original fields.
  assert.deepEqual(inner.value, { ...end, keptBytes: end.totalBytes, timeoutSeconds: 600 })
})

test('over-cap direct waits return the running job at the 100-second timer', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('clock')
  const log = join(f.root, 'timers')
  // Advance only the worker's long wait timers. Leave the launcher, permits, watchdog and router clocks real.
  const preload = [
    'import { appendFileSync } from "node:fs"',
    'const schedule = globalThis.setTimeout',
    'globalThis.setTimeout = (fn, ms, ...args) => {',
    '  if (ms > 90000 && ms <= 110000) {',
    '    appendFileSync(' + JSON.stringify(log) + ', ms + "\\n")',
    '    ms = 10',
    '  }',
    '  return schedule(fn, ms, ...args)',
    '}',
  ].join('\n')
  const previous = process.env.NODE_OPTIONS
  try {
    process.env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
    await a.ok('pc_read', read)
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
  }
  const first = await a.ok('pc_exec', { ...long('capped'), waitSeconds: 300 })
  const query = await a.ok('pc_job', { job: first.job, waitSeconds: 300 })
  assert.equal(first.status, 'running')
  assert.equal(query.status, 'running')
  assert.equal(query.job, first.job)
  const timers = readFileSync(log, 'utf8').trim().split('\n').map(Number)
  assert.equal(timers.length, 2)
  assert.ok(timers.every(ms => ms > 98000 && ms <= 100000))
})

test('wait defaults, bounded configuration and a short configured cap for starts, queries and scripts', async t => {
  assert.equal(schemas.pc_exec.parse(node('run', '')).waitSeconds, 30)
  assert.equal(schemas.pc_job.parse({}).waitSeconds, 0)
  assert.equal(maxWaitSeconds.parse(undefined), 100)
  assert.equal(maxWaitSeconds.parse(110), 110)
  for (const bad of [0, -1, 0.5, 111]) assert.equal(maxWaitSeconds.safeParse(bad).success, false)
  const f = await engine(t, { maxWaitSeconds: 1, callSeconds: 4 })
  const a = await (await f.connect()).add('waiter')
  await a.ok('pc_read', read)
  const start = performance.now()
  const one = node('one', 'require("fs").writeFileSync("ready","");setTimeout(()=>{},60000)')
  const first = a.ok('pc_exec', { ...one, waitSeconds: 100 })
  await until(() => existsSync(join(f.project, 'ready')))
  const second = a.ok('pc_job', { op: 'one', waitSeconds: 100 })
  const script = a.ok('pc_code', { script: 'return await tools.pc_job({op:"one",waitSeconds:100})' })
  await until(() => a.worker()?.calls.size === 3)
  for (const c of a.worker()!.calls.values()) {
    if (!c.script) assert.equal(c.deadline - c.arrival, 6000)
  }
  const [direct, job, inner] = await Promise.all([first, second, script])
  const elapsed = performance.now() - start
  assert.ok(elapsed >= 950 && elapsed < 4000)
  for (const result of [direct, job, inner.value]) {
    assert.equal(result.job, direct.job)
    assert.equal(result.status, 'running')
  }
  await a.ok('pc_job', { job: direct.job, cancel: true })
})

test('zero waits, ordinary polls and lists keep callSeconds', async t => {
  const f = await engine(t, { callSeconds: 7 })
  const a = await (await f.connect()).add('poll')
  await a.ok('pc_read', read)
  const worker = a.worker()!
  worker.child.stdout.pause()
  const pending = [a.ok('pc_exec', long('zero')), a.ok('pc_job', { waitSeconds: 100 }), a.ok('pc_read', read)]
  try {
    await until(() => worker.calls.size === 3)
    for (const call of worker.calls.values()) assert.equal(call.deadline - call.arrival, 7000)
  } finally { worker.child.stdout.resume() }
  const [start] = await Promise.all(pending)
  assert.equal((await a.ok('pc_job', { job: start!.job })).status, 'running')
})

for (const action of ['revoke', 'stop']) {
  test(action + ' interrupts a long selected wait through the release gate', async t => {
    const f = await engine(t)
    const c = await f.connect()
    const a = await c.add('waiter')
    const { job } = await a.ok('pc_exec', long('live'))
    const pending = a.call('pc_job', { job, waitSeconds: 100 })
    await until(() => !!a.worker()?.calls.values().next().value?.sent)
    const before = performance.now()
    if (action === 'stop') await f.run('stop')
    else await f.run('revoke', c.connection)
    const reply = await pending
    assert.ok(performance.now() - before < 5000)
    assert.deepEqual(Object.keys(reply), ['error'])
    assert.equal(reply.error.code, 'denied')
  })
}

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startRouter } from '../../src/router.ts'
import { openDatabase } from '../../src/state.ts'
import { node } from '../worker/fixture.ts'
import { engine, full, long, read, until } from './fixture.ts'

type Stop = { connection: string, agent: string, ended: boolean, drained: boolean, uncertain: boolean }
type Engine = Awaited<ReturnType<typeof engine>>

async function stopGrant(f: Engine, connection: string, agent: string, wait = '8000'): Promise<Stop> {
  return JSON.parse(await f.run('grant-stop', connection, agent, '--wait-ms', wait, '--json'))
}

async function grantOf(f: Engine, agent: string) {
  return (await f.list('grants')).find((row: any) => row.agent === agent)
}

test('grant-stop ends one participant for good and leaves the other on the same connection running', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one'), b = await c.add('two')
  await a.ok('pc_exec', long('run'))
  await b.ok('pc_read', read)
  const other = b.worker()
  assert.ok(a.worker() && other)
  const expected = { connection: c.connection, agent: 'one', ended: true, drained: true }
  // A background command still running at the stop is killed. Its outcome is not known.
  assert.deepEqual(await stopGrant(f, c.connection, 'one'), { ...expected, uncertain: true })
  assert.equal(a.worker(), undefined)
  await a.error('pc_read', read, 'denied')
  assert.equal(b.worker(), other)
  await b.ok('pc_read', read)
  const row = await grantOf(f, 'one')
  assert.equal(row.ended, true)
  assert.equal(row.reason, 'stopped by owner')
  assert.equal(row.renewable, false)
  assert.equal((await grantOf(f, 'two')).ended, false)
  await assert.rejects(f.run('grant', 'renew', c.label, 'one'), /Cannot renew/)
  // Repeated calls answer at once and never clear the uncertainty.
  for (let i = 0; i < 2; i++) {
    const begun = performance.now()
    assert.deepEqual(await stopGrant(f, c.connection, 'one'), { ...expected, uncertain: true })
    assert.ok(performance.now() - begun < 1000)
  }
  assert.equal(b.worker(), other)
})

test('an idle or unused participant stops drained and certain, and a repeat is idempotent', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const idle = await c.add('idle')
  await idle.ok('pc_read', read)
  await c.add('unused')
  for (const agent of ['idle', 'unused']) {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await stopGrant(f, c.connection, agent),
        { connection: c.connection, agent, ended: true, drained: true, uncertain: false })
    }
  }
  assert.equal(idle.worker(), undefined)
  await idle.error('pc_read', read, 'denied')
})

test('a started command is told apart from new work refused at the stop', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('busy')
  const started = join(f.project, 'started')
  const blocking = a.call('pc_exec', { ...node('block', "require('fs').writeFileSync('started','');setTimeout(()=>{},60000)"),
    waitSeconds: 20 })
  await until(() => existsSync(started), 9000)
  const [stop, fresh] = await Promise.all([stopGrant(f, c.connection, 'busy'), a.call('pc_read', read)])
  assert.deepEqual(stop, { connection: c.connection, agent: 'busy', ended: true, drained: true, uncertain: true })
  // Accepted before the stop: it may have run. New work: refused, nothing changed.
  assert.equal((await blocking).error?.code, 'withheld')
  assert.equal(fresh.error?.code, 'denied')
  await a.error('pc_exec', long('after'), 'denied')
})

test('reads racing a stop either finish before the commit or are refused', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('race')
  await a.ok('pc_read', read)
  const calls = Array.from({ length: 6 }, () => a.call('pc_read', read))
  const stop = await stopGrant(f, c.connection, 'race')
  for (const value of await Promise.all(calls)) assert.ok(!value.error || value.error.code === 'denied', JSON.stringify(value))
  assert.deepEqual(stop, { connection: c.connection, agent: 'race', ended: true, drained: true, uncertain: false })
  await a.error('pc_read', read, 'denied')
})

test('an expired grant is ended for good, not left renewable', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('short', [...full, '--hours', '0.001'])
  f.advance(3600)
  assert.equal((await grantOf(f, 'short')).reason, 'expired')
  // The heartbeat follows the test clock on the next tick.
  await delay(1200)
  assert.deepEqual(await stopGrant(f, c.connection, 'short'),
    { connection: c.connection, agent: 'short', ended: true, drained: true, uncertain: false })
  const row = await grantOf(f, 'short')
  assert.equal(row.reason, 'stopped by owner')
  assert.equal(row.renewable, false)
  await assert.rejects(f.run('grant', 'renew', c.label, a.agent), /Cannot renew/)
})

test('without a live router the stop commits but is not drained, and a new run confirms it', async t => {
  const f = await engine(t, {}, {}, true)
  const c = await f.connect()
  const a = await c.add('offline')
  await a.ok('pc_read', read)
  f.http.close()
  await f.closed
  // A clean shutdown ended every worker, so nothing can be outstanding.
  const begun = performance.now()
  assert.deepEqual(await stopGrant(f, c.connection, 'offline'),
    { connection: c.connection, agent: 'offline', ended: true, drained: false, uncertain: false })
  assert.ok(performance.now() - begun < 1000)
  const restarted = await startRouter({ local: true, port: 0, shareLocalPorts: true })
  try {
    f.move(restarted.url)
    assert.deepEqual(await stopGrant(f, c.connection, 'offline'),
      { connection: c.connection, agent: 'offline', ended: true, drained: true, uncertain: false })
    await a.error('pc_read', read, 'denied')
  } finally {
    restarted.http.close()
    await restarted.closed
  }
})

test('a router run that did not shut down cleanly leaves the stop uncertain', async t => {
  const f = await engine(t, {}, {}, true)
  const c = await f.connect()
  const a = await c.add('restart'), b = await c.add('stay')
  await a.ok('pc_read', read)
  f.http.close()
  await f.closed
  // Simulate a run that died without its shutdown: its row still has a heartbeat.
  const db = openDatabase()
  try { db.prepare("UPDATE router SET heartbeat=1, boot='crashed-run'").run() } finally { db.close() }
  assert.deepEqual(await stopGrant(f, c.connection, 'restart'),
    { connection: c.connection, agent: 'restart', ended: true, drained: false, uncertain: true })
  const restarted = await startRouter({ local: true, port: 0, shareLocalPorts: true })
  try {
    f.move(restarted.url)
    // The new run holds no worker of this grant, but cannot account for the previous run's work.
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await stopGrant(f, c.connection, 'restart'),
        { connection: c.connection, agent: 'restart', ended: true, drained: true, uncertain: true })
    }
    await a.error('pc_read', read, 'denied')
    await b.ok('pc_read', read)
  } finally {
    restarted.http.close()
    await restarted.closed
  }
})

test('grant-stop takes an exact connection UUID, a known agent and --json', async t => {
  const f = await engine(t)
  const c = await f.connect()
  await c.add('known')
  await assert.rejects(f.run('grant-stop', c.label, 'known', '--json'), /connection UUID/)
  await assert.rejects(f.run('grant-stop', c.connection, 'known'), /connection UUID/)
  await assert.rejects(f.run('grant-stop', c.connection, 'known', '--wait-ms', '-1', '--json'), /connection UUID/)
  await assert.rejects(f.run('grant-stop', c.connection, 'missing', '--json'), /Unknown grant/)
  assert.equal((await grantOf(f, 'known')).ended, false)
})

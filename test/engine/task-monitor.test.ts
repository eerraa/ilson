import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { activity } from '../../src/activity.ts'
import { claim, markPrefix } from '../../src/marks.ts'
import { hash, openDatabase } from '../../src/state.ts'
import { requestStop, taskMonitor, taskRef, taskSnapshot } from '../../src/task-monitor.ts'
import { engine, long, read, until } from './fixture.ts'

const tasks = () => taskSnapshot().tasks
const never = () => assert.fail()

// A home with one connection, for a monitor without a router.
function monitored(t: TestContext) {
  const old = process.env.ILSON_HOME
  const home = mkdtempSync(join(tmpdir(), 'ilson-monitor-'))
  process.env.ILSON_HOME = home
  const db = openDatabase()
  t.after(() => {
    db.close()
    if (old === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  db.exec(`INSERT INTO clients VALUES ('test','Test','[]','none',NULL);
    INSERT INTO connections (id,client,label,ceiling) VALUES ('private','test','local','{}')`)
  return { home, db, owner: { incarnation: 'w', grant: { connection: 'private', agent: 'agent' } } }
}

test('only the selected command stops, including duplicates, stale keys and simultaneous jobs', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const a = await c.add('tester')
  const first = await a.ok('pc_exec', long('private-first'))
  await until(() => tasks().length === 1)
  const selected = tasks()[0]!
  assert.equal(selected.connection, hash(c.connection).slice(0, 12))
  assert.equal(selected.result, 'running')
  const other = await a.ok('pc_exec', long('private-other'))
  await until(() => tasks().length === 2)
  const before = await f.list('grants')
  const view = JSON.stringify([tasks(), activity(f.home, true)])
  for (const secret of [first.job, other.job, c.connection]) {
    assert.ok(!view.includes(secret))
  }
  // The owner tells two running commands apart by the names the agent gave them.
  assert.ok(activity(f.home, true).rows.some(r => r.ref === selected.ref && r.about?.endsWith(' · private-first') &&
    r.command?.includes('setTimeout')))
  assert.equal(requestStop(first.job), false)
  assert.equal(requestStop(hash('stale')), false)
  assert.equal(requestStop(selected.key!), true)
  assert.equal(requestStop(selected.key!), false)
  assert.equal((await a.ok('pc_job', { job: first.job, waitSeconds: 6 })).status, 'cancelled')
  await until(() => tasks().some(row => row.ref === selected.ref && row.result === 'cancelled' && row.requested))
  assert.equal(requestStop(selected.key!), false)
  assert.equal((await a.ok('pc_job', { job: other.job })).status, 'running')
  assert.deepEqual(await f.list('grants'), before)
  await a.ok('pc_read', read)
})

test('stopping a script leaves its background command available and tracks exit separately', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const a = await (await f.connect()).add('builder')
  const script = a.call('pc_code', { script: 'await tools.pc_exec(' + JSON.stringify(long('nested')) + '); await sleep(10000)' })
  await until(() => tasks().length === 2)
  const selected = tasks().find(r => r.event === 'pc_code')!
  assert.equal(requestStop(selected.key!), true)
  assert.equal((await script).error.code, 'deadline')
  await until(() => tasks().some(row => row.event === 'pc_code' && row.result === 'cancelled'))
  assert.equal((await a.ok('pc_job', { op: 'nested' })).status, 'running')
  const failed = await a.ok('pc_exec', { ...long('error'), args: ['-e', 'process.exit(7)'], waitSeconds: 5 })
  assert.equal(failed.code, 7)
  await until(() => tasks().some(r => r.result === 'failed'))
  const rows = activity(f.home, true).rows
  assert.ok(rows.some(r => r.source === 'inner' && r.event === 'pc_exec' && r.ref === tasks().find(t => t.key)?.ref))
  assert.ok(rows.some(r => r.source === 'call' && r.event === 'pc_exec' && r.result === 'ok' &&
    r.ref === tasks().find(t => t.result === 'failed')?.ref))
  assert.ok(rows.some(r => r.event === 'pc_code' && r.result === 'cancelled' && r.ref === selected.ref))
})

test('read-only history masks unexpected data, separates same names and ignores absent homes', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const a = await c.add('reader', [])
  await a.error('pc_exec', long('secret'), 'denied')
  const line = { time: new Date(), connection: 'another', agent: 'reader', tool: 'pc_read', code: 'private', path: 'C:\\docs\\a.txt', command: 'npm test', script: 'private' }
  appendFileSync(join(a.state, 'log.jsonl'), JSON.stringify(line) + '\n' + JSON.stringify({ ...line, lostRows: 3 }) + '\n')
  const { rows, skipped } = activity(f.home, true)
  assert.equal(skipped, 1)
  assert.equal(new Set(rows.map(r => r.connection)).size, 2)
  assert.ok(rows.some(r => r.result === 'denied'))
  assert.ok(rows.some(r => r.result === 'unknown'))
  assert.doesNotMatch(JSON.stringify(rows), /private|another/)
  assert.ok(rows.some(r => r.about === 'C:\\docs\\a.txt' && r.command === 'npm test'))
  assert.doesNotMatch(JSON.stringify(activity(f.home)), /npm test/)
  const missing = join(f.root, 'missing')
  process.env.ILSON_HOME = missing
  try {
    assert.deepEqual(taskSnapshot(), { tasks: [], available: false })
    assert.equal(requestStop(hash('missing')), false)
    assert.equal(existsSync(missing), false)
  } finally { process.env.ILSON_HOME = f.home }
})

test('worker loss, restart, history cap and a retained live command', async t => {
  const { home, db, owner } = monitored(t)
  const mark = await claim(markPrefix(home), 'next')
  t.after(() => mark.close())
  const now = Date.now()
  db.prepare('INSERT INTO router (id,boot,pid,started,heartbeat,completed,workers,ended) VALUES(1,?,?,?,?,0,1,0)')
    .run('next', process.pid, now, now)
  const m = taskMonitor(db, 'boot', Date.now)
  m.start(owner, 'pc_code', 'one', never)
  m.lost(owner)
  m.sync()
  assert.equal(tasks()[0]?.result, 'unknown')
  m.start(owner, 'pc_exec', 'live', never)
  for (let i = 0; i < 510; i++) {
    m.start(owner, 'pc_exec', String(i), never, 'manuals.notes')
    m.finish(owner, 'pc_exec', String(i), 'ok')
  }
  m.sync()
  assert.equal(tasks().length, 501)
  assert.equal(tasks().filter(r => r.target === 'manuals.notes').length, 500)
  const stale = db.prepare('SELECT key FROM manager_tasks WHERE ended IS NULL').get()!
  assert.equal(requestStop(String(stale.key)), false)
  assert.equal(taskSnapshot().available, false)
  const next = taskMonitor(db, 'next', Date.now)
  next.sync()
  assert.equal(taskSnapshot().available, true)
  assert.equal(tasks().length, 500)
  assert.ok(tasks().every(row => !row.key))
  assert.equal(db.prepare('SELECT count(*) AS n FROM manager_tasks WHERE ended IS NULL').get()!.n, 0)
  // Even a repeated internal ID must not let the old UI target a later router.
  let stopped = 0
  next.start(owner, 'pc_exec', 'live', () => stopped++)
  next.sync()
  const current = tasks().find(row => row.key)!
  assert.notEqual(current.key, stale.key)
  assert.equal(requestStop(String(stale.key)), false)
  assert.equal(requestStop(current.ref), false)
  next.sync()
  assert.equal(stopped, 0)
  assert.equal(requestStop(current.key!), true)
  next.sync()
  next.sync()
  assert.equal(stopped, 1)
})

test('a corrected PC clock changes neither which results are kept nor how long a task took', t => {
  const { db, owner } = monitored(t)
  let wall = Date.parse('2026-06-01T12:00:00Z'), measured = 0
  t.mock.method(performance, 'now', () => measured)
  const m = taskMonitor(db, 'boot', () => wall)
  const row = (id: string) => tasks().find(task => task.ref === taskRef(id))
  for (const id of ['first', 'back', 'forward', 'lost']) m.start(owner, 'pc_exec', id, never)
  for (let i = 0; i < 500; i++) {
    wall++
    m.start(owner, 'pc_exec', String(i), never)
    m.finish(owner, 'pc_exec', String(i), 'ok')
  }
  // The last to finish is kept, also when it started before all the others.
  m.finish(owner, 'pc_exec', 'first', 'ok')
  m.sync()
  assert.ok(row('first'))
  assert.equal(row('0'), undefined)
  measured += 5000
  wall -= 86_400_000
  m.finish(owner, 'pc_exec', 'back', 'failed')
  m.sync()
  assert.deepEqual([row('back')?.result, row('back')?.ms, row('1')], ['failed', 5000, undefined])
  wall += 2 * 86_400_000
  m.finish(owner, 'pc_exec', 'forward', 'ok')
  m.sync()
  assert.equal(row('forward')?.ms, 5000)
  // The router ended before this one, so nobody measured it.
  taskMonitor(db, 'next', () => wall).sync()
  assert.deepEqual([row('lost')?.result, row('lost')?.ms], ['unknown', undefined])
})

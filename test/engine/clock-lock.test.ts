// Another process can record a later grant clock (wall) while this one waits for the
// write lock, or just before this one's read. A time read before the lock or the read
// snapshot then looks older than that record, which expired() treats as a rollback.
// These tests make that interleaving happen deterministically with a second process.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkPermission, permission } from '../../src/grants.ts'
import { managedCli } from '../../src/harness/managed-cli.ts'
import { bindManagedRun, bindingFor, pendingWork } from '../../src/harness/managed-store.ts'
import { openDatabase, snapshotAt, stopCount, transactionAt } from '../../src/state.ts'
import { engine, until } from './fixture.ts'

const fixture = fileURLToPath(new URL('./clock-race.fixture.ts', import.meta.url))
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

async function setup(t: TestContext, router = false) {
  // Registered first so the database closes before the fixture removes its home.
  let db: ReturnType<typeof openDatabase> | undefined
  t.after(() => db?.close())
  const f = await engine(t)
  const c = await f.connect([])
  await c.add('reader', [])
  if (!router) {
    // No router: only this test and the second process touch the clock.
    f.http.close()
    f.http.closeAllConnections()
    await f.closed
  }
  db = openDatabase()
  const connection: string = c.connection, agent = 'reader'
  const wall = () => Number(db!.prepare('SELECT value FROM numbers WHERE name=?').get('wall:' + connection + '/' + agent)!.value)
  const grant = () => ({ ...db!.prepare('SELECT ended, reason FROM grants WHERE connection=? AND agent=?').get(connection, agent) })
  return { f, db, connection, agent, wall, grant }
}

function second(...args: string[]) {
  const proc = spawn(process.execPath, ['--no-warnings', fixture, ...args],
    { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, windowsHide: true })
  const lines: string[] = []
  let stderr = ''
  createInterface({ input: proc.stdout! }).on('line', line => lines.push(line))
  proc.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exit = new Promise<number | null>(resolve => proc.once('exit', code => resolve(code)))
  return {
    async line(prefix: string) {
      await until(() => lines.some(l => l.startsWith(prefix)), 15000)
      return lines.find(l => l.startsWith(prefix))!
    },
    async done() { assert.equal(await exit, 0, stderr) },
  }
}

// The second process holds the write lock, then records a later wall and commits.
async function lockedBy(connection: string, agent: string) {
  const holder = second('hold', connection, agent, '400')
  await holder.line('locked')
  return holder
}

// A clock that takes its time, then lets the second process record a later wall and
// waits until that has committed. A read that queries after taking its time then sees
// a wall newer than its time.
function racingClock(root: string, connection: string, agent: string, name: string) {
  const go = join(root, name + '.go'), done = join(root, name + '.done')
  const other = second('signal', connection, agent, go, done)
  let taken: number | undefined
  const clock = () => {
    taken = Date.now()
    writeFileSync(go, '')
    const until = Date.now() + 10000
    while (!existsSync(done)) {
      assert(Date.now() < until, 'second process did not commit')
      pause(1)
    }
    return taken
  }
  return { clock, other, taken: () => taken!, wall: () => Number(readFileSync(done, 'utf8')) }
}

test('reproduction: a time read before waiting for the lock ends a live grant as expired', async t => {
  const { db, connection, agent, wall, grant } = await setup(t)
  const holder = await lockedBy(connection, agent)
  // The old order: the time is read first, then the write lock is awaited.
  const before = Date.now()
  assert.equal(permission(db, connection, agent, before, stopCount(db)), undefined)
  await holder.done()
  assert(before < wall(), 'the second process recorded a later wall while this one waited')
  assert.deepEqual(grant(), { ended: 1, reason: 'expired' })
})

test('a permission check reads its time under the write lock and keeps the grant live', async t => {
  const { db, connection, agent, wall, grant } = await setup(t)
  const holder = await lockedBy(connection, agent)
  const before = Date.now()
  let read: number | undefined, locked: boolean | undefined
  const live = permission(db, connection, agent, () => { locked = db.isTransaction; return read = Date.now() }, stopCount(db))
  await holder.done()
  assert.ok(live)
  assert.equal(locked, true)
  assert(before < wall() && wall() <= read!, 'the time was read after the other record')
  assert.deepEqual(grant(), { ended: 0, reason: null })
})

test('reproduction: acceptance-lock with a time read before the lock revokes the run (the host failure)', async t => {
  const { db, connection, agent, grant } = await setup(t, true)
  bindManagedRun(db, { connection, workerAgent: agent, generation: 'legacy:0', grantRef: 'grant', mode: 'pi_bridge',
    verifyMode: 'none', deadline: Date.now() + 120000, initialFollowUps: 1, initialReviewCap: 0, initialCheckCap: 0,
    runId: 'r', attemptId: 'a', requestId: 'bind' })
  await until(() => pendingWork(db, bindingFor(db, 'r')!, Date.now()).activeTaskCount === 0, 15000)
  const holder = await lockedBy(connection, agent)
  const input = { queryId: 'q', runId: 'r', attemptId: 'a', resultId: 'res', submissionId: null, snapshotHash: null, specHash: null }
  // The old order: managed-cli read the time, then the write waited for the lock.
  const before = Date.now()
  const answer = JSON.parse(await managedCli('acceptance-lock', ['--json'], async () => input, () => before))
  await holder.done()
  assert.deepEqual([answer.status, answer.reasonCode], ['unmatched', 'run_permanently_closed'])
  assert.equal(bindingFor(db, 'r')!.status, 'revoked')
  assert.deepEqual(grant(), { ended: 1, reason: 'expired' })
})

test('acceptance-lock that waited for the lock stays locked instead of revoking the run', async t => {
  // A live router, as in the host run: acceptance needs its task count.
  const { db, connection, agent, grant } = await setup(t, true)
  bindManagedRun(db, { connection, workerAgent: agent, generation: 'legacy:0', grantRef: 'grant', mode: 'pi_bridge',
    verifyMode: 'none', deadline: Date.now() + 120000, initialFollowUps: 1, initialReviewCap: 0, initialCheckCap: 0,
    runId: 'r', attemptId: 'a', requestId: 'bind' })
  await until(() => pendingWork(db, bindingFor(db, 'r')!, Date.now()).activeTaskCount === 0, 15000)
  const holder = await lockedBy(connection, agent)
  const input = { queryId: 'q', runId: 'r', attemptId: 'a', resultId: 'res', submissionId: null, snapshotHash: null, specHash: null }
  const answer = JSON.parse(await managedCli('acceptance-lock', ['--json'], async () => input, Date.now))
  await holder.done()
  assert.equal(answer.status, 'locked', JSON.stringify(answer))
  assert.equal(answer.acceptanceProof.matched, true)
  assert.equal(bindingFor(db, 'r')!.status, 'bound')
  assert.deepEqual(grant(), { ended: 0, reason: null })
})

test('reproduction and fix: a read takes its time after its snapshot, not before', async t => {
  const { f, db, connection, agent, grant } = await setup(t)
  // The old order: the time first, then the queries. A later wall lands in between.
  const old = racingClock(f.root, connection, agent, 'old')
  const time = old.clock()
  assert.equal(checkPermission(db, connection, agent, time, stopCount(db), true), undefined)
  await old.other.done()
  assert(old.taken() < old.wall())
  // The fix: the snapshot first, then the time. The same interleaving keeps the grant live.
  const fixed = racingClock(f.root, connection, agent, 'fixed')
  const live = snapshotAt(db, fixed.clock, now => checkPermission(db, connection, agent, now, stopCount(db), true))
  await fixed.other.done()
  assert.ok(live)
  assert(fixed.taken() < fixed.wall())
  // Read-only checks never end the grant.
  assert.deepEqual(grant(), { ended: 0, reason: null })
})

test('host-state reads the time inside its snapshot and reports the grant live', async t => {
  const { f, db, connection, agent } = await setup(t)
  bindManagedRun(db, { connection, workerAgent: agent, generation: 'legacy:0', grantRef: 'grant', mode: 'pi_bridge',
    verifyMode: 'none', deadline: Date.now() + 120000, initialFollowUps: 1, initialReviewCap: 0, initialCheckCap: 0,
    runId: 'r', attemptId: 'a', requestId: 'bind' })
  const race = racingClock(f.root, connection, agent, 'state')
  const state = JSON.parse(await managedCli('host-state', ['--run', 'r', '--json'], async () => ({}), race.clock))
  await race.other.done()
  assert(race.taken() < race.wall())
  assert.equal(state.workState.grantLive, true)
})

test('a real clock rollback is still refused under the lock, by one millisecond', async t => {
  const { db, connection, agent, wall, grant } = await setup(t)
  assert.ok(permission(db, connection, agent, Date.now, stopCount(db)))
  const recorded = wall()
  // The same time again is not a rollback.
  assert.ok(permission(db, connection, agent, recorded, stopCount(db)))
  assert.equal(permission(db, connection, agent, () => recorded - 1, stopCount(db)), undefined)
  assert.deepEqual(grant(), { ended: 1, reason: 'expired' })
})

test('the clock is read once, inside the transaction or snapshot, and a fixed time is used as given', async t => {
  const { db } = await setup(t)
  const calls: boolean[] = []
  const clock = () => { calls.push(db.isTransaction); return 42 }
  assert.equal(transactionAt(db, clock, now => now), 42)
  assert.equal(snapshotAt(db, clock, now => now), 42)
  assert.deepEqual(calls, [true, true])
  assert.equal(db.isTransaction, false)
  assert.equal(transactionAt(db, 7, now => now), 7)
  assert.equal(snapshotAt(db, 8, now => now), 8)
  // Nested: an open transaction already holds the lock.
  assert.equal(transactionAt(db, clock, () => transactionAt(db, clock, now => now)), 42)
  assert.deepEqual(calls, [true, true, true, true])
  assert.throws(() => snapshotAt(db, clock, () => { throw Error('x') }), /x/)
  assert.equal(db.isTransaction, false)
})

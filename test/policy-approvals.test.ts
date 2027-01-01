import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { authorizeOnce, clearApprovals, pendingCount, reviewApprovals } from '../src/core/policy-approvals.ts'

const time = 1_800_000_000_000
const ttl = 5 * 60_000
const conn = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'
const key = 'abcdefghijkl'
const args = { script:'Remove-Item -Recurse C:\\data', path:'C:\\data', contents:'x\ny' }

function memory() {
  return new DatabaseSync(':memory:')
}

function tx<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

const ask = (db: DatabaseSync, options: { id?: string, epoch?: string, args?: Record<string, unknown>,
  reason?: string, scope?: string, now?: number, tool?: string } = {}) =>
  tx(db, () => authorizeOnce(db, options.id ?? conn, options.epoch ?? 'e1', 'agent-1', options.tool ?? 'shell',
    options.args ?? args, options.reason ?? 'clean build output', options.scope ?? 's1', options.now ?? time))

const inspect = (db: DatabaseSync, options: { id?: string, epoch?: string, now?: number } = {}) =>
  tx(db, () => reviewApprovals(db, options.id ?? conn, options.epoch ?? 'e1', 'inspect', { action:'approvals', key }, options.now ?? time))

const decide = (db: DatabaseSync, item: string, allow: boolean, options: { id?: string, epoch?: string, now?: number } = {}) =>
  tx(db, () => reviewApprovals(db, options.id ?? conn, options.epoch ?? 'e1', 'apply',
    { action:'decide', key, id:item, allow }, options.now ?? time))

function items(db: DatabaseSync, options: { id?: string, epoch?: string, now?: number } = {}) {
  const result = inspect(db, options)
  assert.equal(result.status, 'ok')
  assert.ok('items' in result)
  return result.items
}

test('approval is one-shot and bound to the exact request', () => {
  const db = memory()
  assert.equal(pendingCount(db, conn, 'e1', time), 0)
  assert.deepEqual(items(db), [])
  assert.equal(ask(db), 'pending')
  assert.equal(ask(db), 'pending')
  assert.equal(pendingCount(db, conn, 'e1', time), 1)

  const [item, ...rest] = items(db)
  assert.equal(rest.length, 0)
  assert.match(item!.id, /^[\w-]{43}$/)
  assert.deepEqual({ ...item, id:undefined }, { id:undefined, agent:'agent-1', tool:'shell', reason:'clean build output',
    created:time, expires:time + ttl, detail:JSON.stringify(args, null, 2) })

  assert.deepEqual(decide(db, item!.id, true), { status:'ok', applied:true })
  assert.deepEqual(decide(db, item!.id, true), { status:'changed' })
  assert.equal(pendingCount(db, conn, 'e1', time), 0)
  assert.deepEqual(items(db), [])
  const stored = db.prepare('SELECT detail FROM policy_approvals').all()
  assert.deepEqual(stored.map(row => row.detail), [null])

  // A different request is not covered by the approval.
  for (const change of [{ args:{ ...args, path:'C:\\other' } }, { reason:'other' }, { scope:'s2' }, { tool:'write' },
    { id:other }]) assert.equal(ask(db, change), 'pending')
  assert.equal(ask(db), 'approved')
  // Consumed: the next identical call is a new request.
  assert.equal(ask(db), 'pending')
  assert.equal(pendingCount(db, conn, 'e1', time), 5)
})

test('denial suppresses repeats until it expires', () => {
  const db = memory()
  assert.equal(ask(db), 'pending')
  const [item] = items(db)
  assert.deepEqual(decide(db, item!.id, false), { status:'ok', applied:true })
  assert.equal(ask(db, { now:time + 1000 }), 'denied')
  assert.equal(ask(db, { now:time + ttl - 1 }), 'denied')
  assert.equal(pendingCount(db, conn, 'e1', time), 0)
  assert.equal(ask(db, { now:time + ttl }), 'pending')
  assert.equal(db.prepare('SELECT count(*) AS n FROM policy_approvals').get()!.n, 1)
})

test('pending and approved requests expire', () => {
  const db = memory()
  assert.equal(ask(db), 'pending')
  assert.equal(pendingCount(db, conn, 'e1', time + ttl - 1), 1)
  assert.equal(pendingCount(db, conn, 'e1', time + ttl), 0)
  const [item] = items(db)
  assert.deepEqual(decide(db, item!.id, true, { now:time + ttl }), { status:'changed' })
  assert.equal(db.prepare('SELECT count(*) AS n FROM policy_approvals').get()!.n, 0)

  assert.equal(ask(db), 'pending')
  const [next] = items(db)
  assert.deepEqual(decide(db, next!.id, true), { status:'ok', applied:true })
  assert.equal(ask(db, { now:time + ttl }), 'pending')
})

test('a new policy epoch isolates earlier requests and decisions', () => {
  const db = memory()
  assert.equal(ask(db), 'pending')
  const [item] = items(db)
  assert.deepEqual(decide(db, item!.id, true), { status:'ok', applied:true })
  assert.equal(pendingCount(db, conn, 'e2', time), 0)
  assert.equal(ask(db, { epoch:'e2' }), 'pending')
  // The approval from e1 is gone, also when the epoch returns.
  assert.equal(ask(db), 'pending')
  const [fresh, ...rest] = items(db)
  assert.equal(rest.length, 0)
  // Activity under another epoch removes the stale rows: the request cannot be decided there.
  assert.deepEqual(decide(db, fresh!.id, true, { epoch:'e2' }), { status:'changed' })
  assert.equal(pendingCount(db, conn, 'e1', time), 0)
  assert.deepEqual(items(db), [])
})

test('review is limited to its own connection', () => {
  const db = memory()
  assert.equal(ask(db), 'pending')
  const [item] = items(db)
  assert.deepEqual(items(db, { id:other }), [])
  assert.deepEqual(decide(db, item!.id, true, { id:other }), { status:'changed' })
  clearApprovals(db, other)
  assert.equal(pendingCount(db, conn, 'e1', time), 1)
  tx(db, () => clearApprovals(db, conn))
  assert.equal(pendingCount(db, conn, 'e1', time), 0)
  assert.deepEqual(decide(db, item!.id, true), { status:'changed' })
})

test('at most 24 live requests per connection', () => {
  const db = memory()
  for (let i = 0; i < 24; i++) assert.equal(ask(db, { args:{ n:i } }), 'pending')
  assert.equal(ask(db, { args:{ n:24 } }), 'denied')
  assert.equal(ask(db, { args:{ n:3 } }), 'pending')
  assert.equal(ask(db, { id:other }), 'pending')
  assert.equal(pendingCount(db, conn, 'e1', time), 24)
  assert.equal(ask(db, { args:{ n:24 }, now:time + ttl }), 'pending')
})

test('oversized or non-JSON requests are denied without storing anything', () => {
  const db = memory()
  const big = 'é'.repeat(16_400)
  assert.equal(ask(db, { args:{ contents:big } }), 'denied')
  assert.equal(ask(db, { reason:'r'.repeat(5000) }), 'denied')
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  let deep: unknown = 0
  for (let i = 0; i < 300; i++) deep = [deep]
  for (const bad of [cyclic, { n:Number.NaN }, { u:undefined }, { d:new Date(0) }, { f:() => 1 }, { b:1n }, { deep },
    [1] as unknown as Record<string, unknown>, Object.defineProperty({}, 'x', { get:() => 1, enumerable:true })])
    assert.equal(ask(db, { args:bad }), 'denied')
  assert.equal(tableExists(db), false)

  // Right at the limit the full text is kept.
  const pad = 32_768 - JSON.stringify({ contents:'' }, null, 2).length
  assert.equal(ask(db, { args:{ contents:'a'.repeat(pad) } }), 'pending')
  assert.equal(items(db)[0]!.detail.length, 32_768)
  assert.equal(ask(db, { args:{ contents:'a'.repeat(pad + 1) } }), 'denied')
})

test('strict review schema', () => {
  const db = memory()
  assert.equal(ask(db), 'pending')
  const [item] = items(db)
  const review = (step: string, data: unknown) => tx(db, () => reviewApprovals(db, conn, 'e1', step, data, time))
  for (const [step, data] of [
    ['inspect', { action:'approvals', key, extra:1 }],
    ['inspect', { action:'approvals', key:'short' }],
    ['inspect', { action:'decide', key, id:item!.id, allow:true }],
    ['apply', { action:'decide', key, id:item!.id, allow:'yes' }],
    ['apply', { action:'decide', key, id:item!.id }],
    ['apply', { action:'decide', key, id:item!.id, allow:true, preview:true }],
    ['apply', { action:'decide', key, id:'x', allow:true }],
    ['preview', { action:'approvals', key }],
    ['inspect', null],
  ] as const) assert.deepEqual(review(step, data), { status:'invalid' })
  assert.deepEqual(decide(db, 'A'.repeat(43), true), { status:'changed' })
  assert.equal(pendingCount(db, conn, 'e1', time), 1)
})

test('a missing table is supported on read and created only on first enqueue', () => {
  const db = memory()
  assert.equal(pendingCount(db, conn, 'e1', time), 0)
  assert.deepEqual(items(db), [])
  assert.deepEqual(decide(db, 'A'.repeat(43), true), { status:'changed' })
  clearApprovals(db, conn)
  assert.equal(tableExists(db), false)
  assert.equal(ask(db), 'pending')
  assert.equal(tableExists(db), true)
})

test('writes require the caller transaction and errors carry no arguments', () => {
  const db = memory()
  const secret = 'TOPSECRET-ARGUMENT'
  for (const call of [
    () => authorizeOnce(db, conn, 'e1', 'agent-1', 'shell', { secret }, secret, 's1', time),
    () => reviewApprovals(db, conn, 'e1', 'inspect', { action:'approvals', key }, time),
    () => tx(db, () => authorizeOnce(db, conn, 'e1', 'agent-1', 'shell', { secret }, secret, 's1', Number.NaN)),
    () => tx(db, () => authorizeOnce(db, '', 'e1', 'agent-1', 'shell', { secret }, secret, 's1', time)),
  ]) assert.throws(call, (error: Error) => !String(error.message).includes(secret) && !String(error.stack).includes(secret))
  assert.equal(tableExists(db), false)
})

test('concurrent identical retries consume one approval once', (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-approvals-'))
  const path = join(root, 'state.db')
  const a = new DatabaseSync(path)
  const b = new DatabaseSync(path)
  t.after(() => { a.close(); b.close(); rmSync(root, { recursive:true, force:true, maxRetries:3 }) })
  a.exec('PRAGMA journal_mode=WAL')
  assert.equal(ask(a), 'pending')
  const [item] = items(a)
  assert.deepEqual(decide(a, item!.id, true), { status:'ok', applied:true })

  // Both readers see the approved row before either writes.
  const call = (db: DatabaseSync) => authorizeOnce(db, conn, 'e1', 'agent-1', 'shell', args, 'clean build output', 's1', time)
  a.exec('BEGIN'); b.exec('BEGIN')
  a.prepare('SELECT count(*) FROM policy_approvals').get()
  b.prepare('SELECT count(*) FROM policy_approvals').get()
  const first = call(a)
  a.exec('COMMIT')
  let second: string
  try { second = call(b); b.exec('COMMIT') }
  catch { b.exec('ROLLBACK'); second = 'busy' }
  assert.equal(first, 'approved')
  assert.notEqual(second, 'approved')
  // A retry after the race finds nothing to consume.
  assert.equal(ask(b), 'pending')

  // Immediate writers serialize: the second cannot start while the first holds the lock.
  const [next] = items(a)
  assert.deepEqual(decide(a, next!.id, true), { status:'ok', applied:true })
  a.exec('BEGIN IMMEDIATE')
  assert.throws(() => b.exec('BEGIN IMMEDIATE'))
  assert.equal(call(a), 'approved')
  a.exec('COMMIT')
  assert.equal(ask(b), 'pending')
})

function tableExists(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='policy_approvals'").get()
}

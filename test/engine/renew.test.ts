import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../../src/state.ts'
import { permission } from '../../src/grants.ts'
import { node } from '../worker/fixture.ts'
import { engine, full, read, until } from './fixture.ts'

test('fixed reader renews before and after expiry without changing identity or rights', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add(c.label, ['--hours', '2160'])
  const renew = (...args: string[]) => f.run('grant', 'renew', c.label, a.agent, ...args)
  await a.ok('pc_read', read)
  const [original] = await f.list('grants')
  assert.equal(original.expires - original.created, 2160 * 3600000)
  assert.equal(original.renewable, true)
  await assert.rejects(renew('--hours', '8761'), /hours/)
  await assert.rejects(renew('--write'), /Expected/)
  await renew('--hours', '0.001')
  f.advance(3600)
  const [expired] = await f.list('grants')
  assert.equal(expired.ended, true)
  assert.equal(expired.reason, 'expired')
  assert.equal(expired.renewable, true)
  await a.error('pc_read', read, 'denied')
  await until(() => !a.worker())
  await renew('--hours', '8760')
  const [renewed] = await f.list('grants')
  assert.deepEqual(renewed, { ...original, expires: expired.expires + 8760 * 3600000 })
  await a.ok('pc_read', read)
})

test('renewing after worker expiry returns a stored job without repeating its effect', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('worker', [...full, '--hours', '0.001'])
  const args = node('one', 'require("fs").appendFileSync("runs","x")')
  const result = await a.ok('pc_exec', args)
  const renew = (...args: string[]) => f.run('grant', 'renew', c.connection, a.agent, ...args)
  f.advance(4000)
  await a.error('pc_exec', args, 'denied')
  await until(() => !a.worker())
  await assert.rejects(renew('--hours', '73'), /hours/)
  await renew('--hours', '72')
  assert.equal((await a.ok('pc_exec', args)).job, result.job)
  assert.equal(readFileSync(join(f.project, 'runs'), 'utf8'), 'x')
  a.worker()!.child.kill()
  await until(() => !a.worker())
  renameSync(join(a.state, 'journal.db'), join(a.state, 'aside.db'))
  await assert.rejects(renew(), /journal/)
  await a.error('pc_exec', args, 'denied')
  await until(() => !a.worker())
  renameSync(join(a.state, 'aside.db'), join(a.state, 'journal.db'))
  await assert.rejects(renew(), /journal/)
  assert.equal((await f.list('grants'))[0].renewable, false)
})

test('expiry during a running command leaves an unfinished op unknown after renewal', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('busy', [...full, '--hours', '0.001'])
  const marker = join(f.project, 'marker')
  const args = { ...node('once', 'require("fs").appendFileSync("marker","x");setTimeout(()=>{},60000)'), waitSeconds: 0 }
  await a.ok('pc_exec', args)
  await until(() => existsSync(marker) && readFileSync(marker, 'utf8') === 'x')
  f.advance(4000)
  await until(() => !a.worker())
  await f.run('grant', 'renew', c.connection, a.agent)
  await a.error('pc_exec', args, 'unknown_outcome')
  assert.equal((await a.ok('pc_job', { op: args.op })).status, 'unknown')
  assert.equal(readFileSync(marker, 'utf8'), 'x')
})

test('owner, ceiling and program cuts survive expiry, later policy restoration and renewal', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const fixed = ['--', process.execPath, '-e', 'console.log(1)']
  await f.run('program', 'set', c.connection, 'print', ...fixed)
  const short = ['--hours', '0.001']
  const renew = (id: string, ...args: string[]) => f.run('grant', 'renew', c.label, id, ...args)
  await c.add('reader', short)
  await c.add('writer', [...short, '--write'])
  await c.add('named', [...short, '--commands', 'named', '--program', 'print'])
  await assert.rejects(renew('named', '--hours', '73'), /hours/)
  f.advance(4000)
  assert.ok((await f.list('grants')).every((r: any) => r.renewable && r.ended))
  await f.run('grant', 'end', c.label, 'reader')
  await f.run('program', 'remove', c.connection, 'print')
  await f.run('program', 'set', c.connection, 'print', ...fixed)
  await f.run('ceiling', 'set', c.label, '--folder', f.project)
  await f.run('ceiling', 'set', c.label, '--folder', f.project, ...full)
  await assert.rejects(renew('reader'), /owner/)
  await assert.rejects(renew('writer'), /ceiling/)
  await assert.rejects(renew('named'), /program/)
  assert.ok((await f.list('grants')).every((r: any) => !r.renewable))
})

test('expiry without a sweep can renew, revoked connections and replaced roots cannot', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const folder = join(f.project, 'guide')
  mkdirSync(folder)
  await c.add('guide', ['--hours', '0.001'], folder)
  const renew = () => f.run('grant', 'renew', c.label, 'guide')
  f.advance(4000)
  await renew()
  const [row] = await f.list('grants')
  assert.equal(row.expires - row.created, 4000 + 12 * 3600000)
  renameSync(folder, folder + '-old')
  mkdirSync(folder)
  await assert.rejects(renew(), /folder changed/)
  await c.add('expired', ['--hours', '0.001'])
  f.advance(4000)
  await f.list('grants')
  await f.run('revoke', c.connection)
  await assert.rejects(renew(), /activated/)
  const rows = await f.list('grants')
  assert.deepEqual(rows.map((r: any) => r.reason), ['connection revoked', 'expired'])
  assert.ok(rows.every((r: any) => !r.renewable))
})

test('legacy named grant without proof cannot renew a redefined program', async t => {
  const f = await engine(t)
  const c = await f.connect()
  await f.run('program', 'set', c.connection, 'print', '--', process.execPath, '-e', 'console.log(2)')
  const a = await c.add('legacy', [])
  const db = openDatabase()
  try {
    // Reconstruct exactly the old name-only grant after the old policy editor skipped an expired row.
    db.exec("UPDATE grants SET ended=1,reason='expired',commands='named',programs='[\"print\"]'")
  } finally { db.close() }
  await assert.rejects(f.run('grant', 'renew', c.label, a.agent), /program/)
  assert.equal((await f.list('grants'))[0].renewable, false)
  await a.error('pc_read', read, 'denied')
})

test('elapsed time expires a renewed writer even if wall time stalls or rolls back', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('writer')
  await a.ok('pc_read', read)
  for (const shift of [-1000, 0]) {
    await f.run('grant', 'renew', c.label, a.agent, '--hours', '0.0001')
    f.advance(shift)
    await delay(500)
    if (shift) f.advance(500)
    await a.error('pc_read', read, 'denied')
    assert.equal((await f.list('grants'))[0].reason, 'expired')
  }
})

test('persisted clock history detects rollback after reopening and permits explicit renewal', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('writer', ['--write', '--hours', '72'])
  const [{ created }] = await f.list('grants')
  f.advance(1200000)
  await a.ok('pc_read', read)
  f.http.close()
  await f.closed
  f.advance(-600000)
  const db = openDatabase()
  try {
    assert.equal(permission(db, c.connection, a.agent, created + 600000, 0), undefined)
    await f.run('grant', 'renew', c.label, a.agent, '--hours', '72')
    assert.ok(permission(db, c.connection, a.agent, created + 600000, 0))
  } finally { db.close() }
})

test('verified named renewal preserves its definition and rejects a mismatched fingerprint', async t => {
  const f = await engine(t)
  const c = await f.connect()
  await f.run('program', 'set', c.connection, 'print', '--', process.execPath, '-e', 'console.log(1)')
  const a = await c.add('named', ['--commands', 'named', '--program', 'print', '--hours', '0.001'])
  f.advance(3600)
  await f.list('grants')
  const renew = () => f.run('grant', 'renew', c.label, a.agent, '--hours', '72')
  await renew()
  const args = { op: 'run', program: 'print', args: [] }
  assert.equal((await a.ok('pc_exec', args)).output.trim(), '1')
  const db = openDatabase()
  try {
    db.exec("UPDATE connections SET ceiling=json_set(ceiling,'$.programs[0].args[1]','console.log(2)')")
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5)
  } finally { db.close() }
  await assert.rejects(renew(), /program/)
  await a.error('pc_exec', { ...args, op: 'second' }, 'denied')
})

test('opening populated v5 state without clock or program metadata leaves it byte-for-byte intact', async t => {
  const f = await engine(t)
  const c = await f.connect()
  await c.add('reader', [])
  f.http.close()
  await f.closed
  const db = openDatabase()
  try {
    db.exec("DELETE FROM numbers WHERE name<>'stop'; DELETE FROM flags")
  } finally { db.close() }
  const path = join(f.home, 'state.db')
  const before = readFileSync(path)
  const reopened = openDatabase()
  try { assert.equal(reopened.prepare('PRAGMA user_version').get()!.user_version, 5) } finally { reopened.close() }
  assert.ok(before.equals(readFileSync(path)))
  await f.run('grant', 'renew', c.label, 'reader', '--hours', '8760')
})

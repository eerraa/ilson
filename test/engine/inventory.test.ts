import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { cli } from '../../src/cli.ts'
import { wizard } from '../../src/catalog-wizard.ts'
import { binding, recordClock } from '../../src/grants.ts'
import { openDatabase, type Ceiling } from '../../src/state.ts'
import { bridge } from '../../src/worker/catalog-program.ts'

test('inventory projects one private, read-only snapshot without sweeping connections or grants', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-inventory-'))
  const previous = process.env.ILSON_HOME
  const home = join(root, 'home')
  process.env.ILSON_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const time = Date.now()
  const read = () => cli(['inventory', '--json'], () => time)
  await assert.rejects(cli(['inventory', '--json', 'extra']), /Expected inventory/)
  await assert.rejects(read(), { message: 'Cannot read ilson inventory', code: 'uninitialized' })
  assert.deepEqual(await wizard('check', { key: 'abcdef123456', label: 'sample' }), { status: 'uninitialized' })
  assert.equal(existsSync(home), false)
  const db = openDatabase()
  try {
    assert.equal(await read(), '[]')
    const catalog = { name: 'catalog-notes', path: process.execPath, args: [bridge, 'private-manifest', 'a'.repeat(64)] }
    const policy: Ceiling = { write: true, commands: 'all',
      folders: [{ path: 'private-root', dev: 'private', ino: 'private' }],
      programs: [catalog, { ...catalog, name: 'catalog-fake', args: ['private-args'], env: { SECRET: 'private-env' } },
        { ...catalog, name: 'catalog-empty' }] }
    db.exec("INSERT INTO clients VALUES ('client','private-client','[]','none',NULL)")
    const connection = db.prepare("INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES (?, 'client', ?, ?, ?, ?)")
    connection.run('private-one', 'demo', JSON.stringify(policy), 0, 1)
    connection.run('private-two', 'demo', JSON.stringify(policy), 1, 1)
    connection.run('private-three', 'private/path', JSON.stringify(policy), 0, 0)
    connection.run('private-four', 'readonly', JSON.stringify({ ...policy, commands: 'none' }), 0, 1)
    const insert = db.prepare("INSERT INTO grants VALUES ('private-one', ?, 'private-root','1','2',1,?,?,?,?,?,?,0)")
    for (const id of ['worker', 'past', 'ended', 'unbound', 'plain', 'rollback', 'all']) {
      const names = id === 'plain' ? [] : ['catalog-notes', 'catalog-fake'].slice(0, id === 'all' ? 1 : 2)
      const until = time + (id === 'past' ? -1000 : 60000)
      insert.run(id, id === 'all' || id === 'plain' ? 'all' : 'named', JSON.stringify(names),
        time - 2000, until, +(id === 'ended'), id === 'ended' ? 'private-reason' : null)
      if (id !== 'unbound') db.prepare('INSERT INTO flags VALUES (?)').run(binding('private-one', id, names, policy))
      recordClock(db, 'private-one', id, time + (id === 'rollback' ? 500 : -500), until)
    }
    const version = () => db.prepare('PRAGMA data_version').get()!.data_version
    const before = version()
    const text = await read()
    assert.equal(await read(), text)
    assert.equal(version(), before)
    assert.doesNotMatch(text, /private|SECRET|aaaaaaa|\.exe|catalog-bridge|[\\/]/)
    const [one, two, three, four] = JSON.parse(text)
    assert.notEqual(one.key, two.key)
    assert.deepEqual([one.state, two.state, three.state], ['active', 'revoked', 'inactive'])
    assert.equal(three.label, '—')
    assert.deepEqual(one.grants.map((g: {status: string}) => g.status),
      ['issued', 'expired', 'ended', 'blocked', 'issued', 'expired', 'issued'])
    assert.deepEqual(one.catalogs, [{ label: 'notes', agents: ['worker', 'all'] }, { label: 'empty', agents: [] }])
    assert.deepEqual(one.named, [{ label: 'catalog-fake', agents: ['worker'] }])
    assert.deepEqual(two.catalogs[0].agents, [])
    for (const [key, label, status] of [
      [one.key, 'trial', 'ok'], [one.key, 'notes', 'duplicate'], [one.key, 'fake', 'duplicate'],
      [two.key, 'trial', 'inactive'], [three.key, 'trial', 'inactive'], [four.key, 'trial', 'restricted'],
    ]) {
      assert.deepEqual(await wizard('check', { key, label }), { status })
      if (status !== 'ok') assert.deepEqual(await wizard('discover', { key, label }), { status })
    }
    assert.equal(version(), before)
    db.exec("UPDATE connections SET ceiling='private-invalid-json'")
    await assert.rejects(read(), { message: 'Cannot read ilson inventory' })
  } finally { db.close() }
})

test('inventory and wizard distinguish empty storage from an unrelated or unreadable database', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-empty-inventory-'))
  const previous = process.env.ILSON_HOME
  process.env.ILSON_HOME = root
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const path = join(root, 'state.db')
  const read = () => cli(['inventory', '--json'])
  const check = () => wizard('skills-list', { key: 'abcdef123456', label: 'sample' })
  writeFileSync(path, '')
  await assert.rejects(read(), { code: 'uninitialized' })
  assert.deepEqual(await check(), { status: 'uninitialized' })
  assert.deepEqual(readdirSync(root), ['state.db'])
  const db = new DatabaseSync(path)
  try { db.exec('CREATE TABLE unrelated (value TEXT)') } finally { db.close() }
  const unreadable = (e: NodeJS.ErrnoException) => e.message === 'Cannot read ilson inventory' && !e.code
  await assert.rejects(read(), unreadable)
  await assert.rejects(check(), unreadable)
  writeFileSync(path, 'not a database')
  await assert.rejects(read(), { code: 'database_unreadable' })
  await assert.rejects(check(), { code: 'database_unreadable' })
})

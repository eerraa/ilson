import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { grantStopTable } from '../../src/grant-stop.ts'
import { startRouter } from '../../src/router.ts'
import { openDatabase } from '../../src/state.ts'
import { engine, full, long, read } from './fixture.ts'

type Stop = { connection: string, agent: string, ended: boolean, drained: boolean, uncertain: boolean }
type Engine = Awaited<ReturnType<typeof engine>>
type Row = Record<string, any>

const stopGrant = async (f: Engine, connection: string, agent: string): Promise<Stop> =>
  JSON.parse(await f.run('grant-stop', connection, agent, '--wait-ms', '8000', '--json'))
const stops = async (f: Engine, connection: string, ...agents: string[]): Promise<Stop[]> =>
  JSON.parse(await f.run('grant-stops', connection, ...agents, '--json'))
const scoped = async (f: Engine, ...args: string[]): Promise<Row[]> => JSON.parse(await f.run('grants', ...args, '--json'))

test('grants --connection gives the rows of grants --json for one connection or one agent', async t => {
  const f = await engine(t)
  const first = await f.connect(), second = await f.connect()
  await first.add('one')
  await second.add('one', [])
  await first.add('two', ['--hours', '1'])
  await first.add('three')
  await f.run('grant', 'end', first.label, 'three')
  const all: Row[] = await f.list('grants')
  const own = all.filter(row => row.connection === first.connection)
  assert.deepEqual(own.map(row => row.agent), ['one', 'two', 'three'])
  assert.deepEqual(await scoped(f, '--connection', first.connection), own)
  for (const row of own) assert.deepEqual(await scoped(f, '--connection', first.connection, '--agent', row.agent), [row])
  assert.deepEqual(await scoped(f, '--agent', 'one', '--connection', second.connection),
    all.filter(row => row.connection === second.connection))
  assert.deepEqual(await scoped(f, '--connection', first.connection, '--agent', 'missing'), [])
  assert.deepEqual(await scoped(f, '--connection', randomUUID()), [])
  // The text form is the same listing, one line per grant.
  assert.equal((await f.run('grants', '--connection', first.connection)).split('\n').length, 3)
  for (const args of [
    ['--connection', first.label], ['--connection', first.connection.toUpperCase()], ['--agent', 'one'],
    ['--connection', first.connection, '--connection', second.connection], ['--connection', first.connection, '--agent', 'One'],
    ['--connection', first.connection, '--agent', 'one', '--agent', 'two'], ['--connection'], ['--connection', '--agent', 'one'],
    ['--connection', first.connection, 'one'], ['--connection', first.connection, '--all'],
  ]) {
    await assert.rejects(f.run('grants', ...args, '--json'), /^Error: Expected grants \[--connection/, args.join(' '))
  }
  await assert.rejects(f.run('grants', '--connection', first.connection, '--json', '--json'), /Expected grants \[--connection/)
})

test('a scoped listing records the expiry of its own grants only', async t => {
  const f = await engine(t)
  const first = await f.connect(), second = await f.connect()
  await first.add('short', [...full, '--hours', '0.001'])
  await second.add('short', [...full, '--hours', '0.001'])
  f.advance(3600)
  const [own] = await scoped(f, '--connection', first.connection, '--agent', 'short')
  assert.equal(own!.ended, true)
  assert.equal(own!.reason, 'expired')
  const db = openDatabase()
  try {
    assert.deepEqual(db.prepare('SELECT connection, ended FROM grants ORDER BY rowid').all().map(row => ({ ...row })),
      [{ connection: first.connection, ended: 1 }, { connection: second.connection, ended: 0 }])
  } finally { db.close() }
  assert.deepEqual((await f.list('grants')).map((row: Row) => row.reason), ['expired', 'expired'])
})

test('grant-stops rereads earlier stops in argument order and changes nothing', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const busy = await c.add('busy'), idle = await c.add('idle'), open = await c.add('open')
  // A command still running at the stop leaves its outcome unknown, even if it only waited for mail.
  await busy.ok('pc_exec', long('wait'))
  await idle.ok('pc_read', read)
  await open.ok('pc_read', read)
  const stopped = { busy: await stopGrant(f, c.connection, 'busy'), idle: await stopGrant(f, c.connection, 'idle') }
  assert.deepEqual(stopped.busy, { connection: c.connection, agent: 'busy', ended: true, drained: true, uncertain: true })
  assert.deepEqual(stopped.idle, { connection: c.connection, agent: 'idle', ended: true, drained: true, uncertain: false })
  const state = () => {
    const db = openDatabase()
    try {
      return db.prepare(`SELECT g.connection, g.agent, g.ended, g.reason, s.requested, s.since, s.boot, s.acked,
        s.ack_boot, s.drained, s.uncertain FROM grants g LEFT JOIN grant_stops s USING (connection, agent)
        ORDER BY g.rowid`).all().map(row => ({ ...row }))
    } finally { db.close() }
  }
  const before = state()
  for (let i = 0; i < 2; i++) assert.deepEqual(await stops(f, c.connection, 'idle', 'busy'), [stopped.idle, stopped.busy])
  assert.deepEqual(state(), before)
  // A participant that was never stopped refuses the whole batch and keeps working.
  await assert.rejects(f.run('grant-stops', c.connection, 'idle', 'open', '--json'), /No stop request: open/)
  await assert.rejects(f.run('grant-stops', c.connection, 'missing', 'idle', '--json'), /Unknown grant: missing/)
  assert.deepEqual(state(), before)
  await open.ok('pc_read', read)
  // Only the exact participant counts: the same agent id on another connection was never stopped.
  const other = await f.connect()
  await other.add('idle')
  await assert.rejects(f.run('grant-stops', other.connection, 'idle', '--json'), /No stop request: idle/)
  for (const args of [[c.label, 'idle', '--json'], [c.connection.toUpperCase(), 'idle', '--json'], [c.connection, '--json'],
    [c.connection, 'idle'], [c.connection, 'idle', 'idle', '--json'], [c.connection, 'Idle', '--json']]) {
    await assert.rejects(f.run('grant-stops', ...args), /Expected grant-stops <connection UUID> <agent>/, args.join(' '))
  }
})

test('until the live router confirms a stop, every answer keeps a provisional uncertainty', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const idle = await c.add('idle')
  await idle.ok('pc_read', read)
  const seen: Stop[] = [JSON.parse(await f.run('grant-stop', c.connection, 'idle', '--wait-ms', '0', '--json'))]
  for (const end = performance.now() + 9000; !seen.at(-1)!.drained && performance.now() < end;) {
    await delay(20)
    seen.push(...await stops(f, c.connection, 'idle'))
  }
  assert.ok(seen.slice(0, -1).every(row => !row.drained && row.uncertain && row.ended), JSON.stringify(seen))
  // Only the confirmation settles it. Nothing of this participant was left running.
  assert.deepEqual(seen.at(-1), { connection: c.connection, agent: 'idle', ended: true, drained: true, uncertain: false })
})

test('grant-stops confirms only what the live router confirmed and never clears an unknown outcome', async t => {
  const f = await engine(t, {}, {}, true)
  const c = await f.connect()
  const crash = await c.add('crash')
  await c.add('calm')
  await crash.ok('pc_read', read)
  f.http.close()
  await f.closed
  // After a clean shutdown nothing can still run, but no live router has confirmed it.
  const calm = await stopGrant(f, c.connection, 'calm')
  assert.deepEqual(calm, { connection: c.connection, agent: 'calm', ended: true, drained: false, uncertain: false })
  // A run that died without its shutdown may have left work behind.
  const db = openDatabase()
  try { db.prepare("UPDATE router SET heartbeat=1, boot='crashed-run'").run() } finally { db.close() }
  const lost = await stopGrant(f, c.connection, 'crash')
  assert.deepEqual(lost, { connection: c.connection, agent: 'crash', ended: true, drained: false, uncertain: true })
  assert.deepEqual(await stops(f, c.connection, 'calm', 'crash'), [calm, lost])
  const restarted = await startRouter({ local: true, port: 0, shareLocalPorts: true })
  try {
    // The new run settles both rows on its own tick but cannot account for the crashed run's work.
    let batch = await stops(f, c.connection, 'calm', 'crash')
    for (const end = performance.now() + 9000; !batch.every(row => row.drained) && performance.now() < end;) {
      await delay(100)
      batch = await stops(f, c.connection, 'calm', 'crash')
    }
    assert.deepEqual(batch, [{ ...calm, drained: true }, { ...lost, drained: true }])
  } finally {
    restarted.http.close()
    await restarted.closed
  }
})

// The standalone entry point, one process per command as Madang runs it, refusing to load the
// named command handlers.
function command(home: string, unused: string[], ...args: string[]) {
  const urls = unused.map(name => new URL('../../src/' + name + '.ts', import.meta.url).href)
  const guard = `
    import { registerHooks } from 'node:module'
    const unused = new Set(${JSON.stringify(urls)})
    registerHooks({ load(url, context, next) {
      if (unused.has(url)) throw new Error('Unexpected dependency: ' + url)
      return next(url, context)
    } })
  `
  const preload = 'data:text/javascript;base64,' + Buffer.from(guard).toString('base64')
  const child = spawnSync(process.execPath, ['--import', preload, join(import.meta.dirname, '../../src/cli.ts'), ...args],
    { env: { ...process.env, ILSON_HOME: home }, encoding: 'utf8', windowsHide: true })
  return { status: child.status, out: child.stdout.trim(), error: child.stderr.trim() }
}

test('the standalone CLI serves both reads with only their own modules, and grant-stops writes nothing', t => {
  const home = mkdtempSync(join(tmpdir(), 'ilson-grant-status-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const handlers = ['supervisor', 'logon', 'inventory', 'management-state']
  const listing = [...handlers, 'grant-stop']
  assert.equal(command(home, handlers, 'connections', '--json').out, '[]')
  const [one, two] = [randomUUID(), randomUUID()]
  const db = new DatabaseSync(join(home, 'state.db'))
  try {
    db.exec(`
      INSERT INTO clients VALUES ('client','fixture','[]','none',NULL);
      INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES ('${one}','client','one','{}',0,1), ('${two}','client','two','{}',0,1);
      INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires,ended,reason) VALUES
        ('${one}','a','','1','2',0,'none','[]',1,2,1,'stopped by owner'),
        ('${two}','a','','1','2',0,'none','[]',1,2,0,NULL),
        ('${one}','b','','1','2',0,'named','["madang"]',1,2,1,'ended by owner');
    `)
    const own = command(home, listing, 'grants', '--connection', one, '--json')
    const single = command(home, listing, 'grants', '--connection', one, '--agent', 'b', '--json')
    assert.equal(own.status, 0, own.error)
    // Reading one connection left the other connection's expired grant alone.
    assert.equal(db.prepare('SELECT ended FROM grants WHERE connection=?').get(two)!.ended, 0)
    const all: Row[] = JSON.parse(command(home, listing, 'grants', '--json').out)
    assert.deepEqual(JSON.parse(own.out), all.filter(row => row.connection === one))
    assert.deepEqual(JSON.parse(single.out), [all[2]])
    assert.equal(all[1]!.reason, 'expired')

    // Without the table no stop was ever requested. The read must not create it.
    const none = command(home, handlers, 'grant-stops', one, 'a', '--json')
    assert.deepEqual([none.status, none.error], [1, 'No stop request: a'])
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='grant_stops'").get(), undefined)

    grantStopTable(db)
    const insert = db.prepare('INSERT INTO grant_stops VALUES (?,?,?,?,?,?,?,?,?)')
    // a: drained under a run that is gone. b: asked again under a run that died, outcome unknown.
    insert.run(one, 'a', 1, 1, null, 1, 'old-run', 1, 0)
    insert.run(one, 'b', 2, 1, 'crashed-run', 1, 'crashed-run', 0, 1)
    const dump = () => [db.prepare('PRAGMA schema_version').get(), ...db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({ name }) =>
      [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => ({ ...row }))])]
    const before = JSON.stringify(dump())
    const batch = command(home, handlers, 'grant-stops', one, 'b', 'a', '--json')
    assert.equal(batch.status, 0, batch.error)
    assert.deepEqual(JSON.parse(batch.out), [
      { connection: one, agent: 'b', ended: true, drained: false, uncertain: true },
      { connection: one, agent: 'a', ended: true, drained: false, uncertain: false },
    ])
    assert.equal(JSON.stringify(dump()), before)
    assert.equal(command(home, handlers, 'grant-stops', two, 'a', '--json').error, 'No stop request: a')
  } finally { db.close() }
})

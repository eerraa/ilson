// The owner changes only the MCP server's local port from the web manager. Each test uses its own temporary
// Ilson home; nothing here reads or writes the real settings, starts a server or touches any forwarding.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { cli } from '../src/cli.ts'
import { manageConnection, reservedPort } from '../src/connection-management.ts'
import { markPrefix, mark } from '../src/marks.ts'
import { config, enrollment, openDatabase, pinIssuer } from '../src/state.ts'
import { managerPort } from '../src/web-manager.ts'

type Reply = Record<string, any>
const preview = (input: object): Reply => manageConnection('preview', input)
const apply = (input: object, revision?: string): Reply => manageConnection('apply', revision ? { ...input, revision } : input)
const inspect = (): Reply => manageConnection('inspect', { action:'inspect' })

function isolated(t: TestContext, settings?: object, pin?: string) {
  const previous = process.env.ILSON_HOME
  const home = mkdtempSync(join(tmpdir(), 'ilson-forward-port-'))
  process.env.ILSON_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(home, { recursive:true, force:true, maxRetries:3 })
  })
  const db = openDatabase()
  if (pin) pinIssuer(db, pin)
  db.close()
  const file = join(home, 'config.json')
  if (settings) writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  return { home, file }
}

test('the reserved port is the web manager page port', () => {
  assert.equal(reservedPort, managerPort)
  assert.equal(reservedPort, 24025)
})

test('a mistyped address can be corrected until a connection signs in with it, and after that only moved', t => {
  const wrong = 'https://pc.exmaple.org', right = 'https://pc.example.org'
  const { file } = isolated(t, { publicUrl:wrong }, wrong)
  assert.equal(inspect().fixed, false)
  const request = { action:'address', address:right }
  const plan = preview(request)
  assert.equal(plan.status, 'ok')
  assert.equal(apply(request, plan.revision).applied, true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).publicUrl, right)
  let db = openDatabase()
  pinIssuer(db, right)
  db.exec("INSERT INTO clients (id,name,redirects,method) VALUES ('c','x','[]','none')")
  db.exec("INSERT INTO connections (id,client,label,ceiling) VALUES ('a','c','x','{}')")
  db.close()
  assert.equal(inspect().fixed, true)
  const move = preview({ action:'address', address:wrong })
  assert.deepEqual([move.previous, move.connections], [right, ['x']])
  assert.throws(() => config(wrong), /Connections still use another address/)
  db = openDatabase()
  db.exec('UPDATE connections SET revoked=1')
  db.close()
  assert.equal(config(wrong).publicUrl, wrong)
  assert.equal(inspect().fixed, false)
})

test('the first address is saved without a review only while there is none', t => {
  const { file } = isolated(t), saved = () => JSON.parse(readFileSync(file, 'utf8')).publicUrl
  const mine = { action:'address', address:'https://mine.example.org', before:null }
  assert.equal(apply(mine, preview(mine).revision).applied, true)
  // The same press again, as its answer may have been lost, and one of a page that has not seen this address yet.
  for (const address of [mine.address, 'https://theirs.example.org']) assert.equal(preview({ ...mine, address }).status, 'stale')
  assert.equal(saved(), mine.address)
  // With a review, which names what is saved now, it is another matter.
  const { before, ...reviewed } = { ...mine, address:'https://other.example.org' }
  assert.equal(apply(reviewed, preview(reviewed).revision).applied, true)
  assert.equal(saved(), reviewed.address)
})

test('an address is not changed under a server that runs or starts, and keeps settings this version does not know', async t => {
  const { home, file } = isolated(t, { publicUrl:'https://a.example.org', custom:'private' })
  const other = 'https://b.example.org', request = { action:'address', address:other }
  const plan = preview(request)
  const starting = await mark('starting-supervisor-' + markPrefix(home))
  try {
    assert.equal(preview(request).status, 'running')
    assert.equal(apply(request, plan.revision).status, 'running')
    assert.throws(() => config(other), { code:'server_running' })
    assert.equal(config('https://a.example.org').publicUrl, 'https://a.example.org')
  } finally { await new Promise(done => starting.close(done)) }
  assert.equal(config(other).publicUrl, other)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual([saved.publicUrl, saved.custom, saved.port], [other, 'private', 24026])
})

test('config.json with a byte order mark is read and changed like any other', t => {
  const { file } = isolated(t)
  writeFileSync(file, '\uFEFF' + JSON.stringify({ publicUrl:'https://a.example.org', port:8795, custom:'private' }))
  assert.equal(config().port, 8795)
  const request = { action:'port', port:24026 }
  assert.equal(apply(request, preview(request).revision).applied, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { publicUrl:'https://a.example.org', port:24026, custom:'private' })
})

test('another spelling of an HTTPS origin is saved in the standard one, and more than an origin is refused', t => {
  const { file } = isolated(t), saved = () => JSON.parse(readFileSync(file, 'utf8')).publicUrl
  config('HTTPS://PC.Example.org:443/')
  assert.equal(saved(), 'https://pc.example.org')
  const request = { action:'address', address:'https://Other.example.org:443' }, plan = preview(request)
  assert.equal(plan.address, 'https://other.example.org')
  assert.equal(apply(request, plan.revision).applied, true)
  assert.equal(saved(), 'https://other.example.org')
  for (const address of ['http://a.example', 'https://a.example/mcp', 'https://a.example/?x', 'https://a.example/#x', 'https://me@a.example', 'a.example']) {
    assert.throws(() => config(address), { code:'public_url_invalid' }, address)
    assert.equal(preview({ action:'address', address }).status, 'address', address)
  }
  assert.equal(saved(), 'https://other.example.org')
})

test('the command line changes the port under the same rules', async t => {
  const { home, file } = isolated(t, { publicUrl:'https://pc.example.org', port:8795, custom:'private' })
  assert.match(await cli(['config', 'set', 'port', '28086']), /127\.0\.0\.1:28086/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { publicUrl:'https://pc.example.org', port:28086, custom:'private' })
  await cli(['config', 'set', 'port', '28086'])
  for (const wrong of ['80', '70000', 'x', '']) await assert.rejects(cli(['config', 'set', 'port', wrong]), /1024 to 65535/)
  await assert.rejects(cli(['config', 'set', 'port', String(reservedPort)]), /manager/)
  const starting = await mark('starting-supervisor-' + markPrefix(home))
  try { await assert.rejects(cli(['config', 'set', 'port', '28087']), /Shut down the server/) }
  finally { await new Promise(done => starting.close(done)) }
  assert.equal(config().port, 28086)
})

test('a change saved while the command line changes the address is kept', t => {
  const { home, file } = isolated(t, { publicUrl:'https://a.example.org', port:8795 })
  const write = fs.writeFileSync
  let locked = false
  // The moment right before the command writes. The manager cannot save then, an editor can.
  const spy = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    spy.mock.restore()
    syncBuiltinESMExports()
    const other = new DatabaseSync(join(home, 'state.db'), { timeout:0 })
    try { other.exec('BEGIN IMMEDIATE') } catch { locked = true } finally { other.close() }
    write(file, JSON.stringify({ publicUrl:'https://a.example.org', port:24027 }))
    write(...args)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => config('https://b.example.org'), /No change was saved/) } finally { spy.mock.restore(); syncBuiltinESMExports() }
  assert.equal(locked, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { publicUrl:'https://a.example.org', port:24027 })
  assert.deepEqual(fs.readdirSync(home).filter(name => name.endsWith('.tmp')), [])
})

test('a settings file that another program holds open is not called wrong', async t => {
  const { file } = isolated(t, { publicUrl:'https://pc.example.org', port:8795 }), before = readFileSync(file, 'utf8')
  const request = { action:'port', port:28086 }, locked = { code:'config_locked' }
  const held = fs.openSync(file, fs.constants.O_RDONLY | 0x10000000) // UV_FS_O_EXLOCK: shared with nobody
  try {
    await assert.rejects(cli(['up']), locked)
    await assert.rejects(cli(['config', 'show']), locked)
    await assert.rejects(cli(['config', 'set', 'port', '28086']), locked)
    assert.equal(preview(request).status, 'locked')
    const db = openDatabase()
    try { enrollment(db, Date.now() + 60_000) } finally { db.close() }
    const seen = inspect()
    assert.deepEqual([seen.invalid, seen.locked], [true, true])
    await cli(['enroll', 'close'])
  } finally { fs.closeSync(held) }
  // This one lets others read, but not replace the file.
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$f=[IO.File]::Open($env:HELD,'Open','Read','Read');'held';[Console]::In.ReadLine();$f.Close()"],
  { env:{ ...process.env, HELD:file }, windowsHide:true, stdio:['pipe', 'pipe', 'inherit'] })
  try {
    await once(holder.stdout, 'data')
    assert.equal(apply(request, preview(request).revision).status, 'locked')
    assert.throws(() => config('https://other.example.org'), locked)
  } finally {
    const over = once(holder, 'close')
    holder.stdin.end('\n')
    await over
  }
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(apply(request, preview(request).revision).applied, true)
})

test("the local verifier's connection does not hold the address", t => {
  isolated(t, { publicUrl:'https://a.example.org' }, 'https://a.example.org')
  const db = openDatabase()
  db.exec("INSERT INTO clients (id,name,redirects,method) VALUES ('c','x','[]','none')")
  db.exec("INSERT INTO connections (id,client,label,ceiling,activated) VALUES ('v','c','x','{}',1)")
  db.exec("INSERT INTO flags VALUES ('host-verifier:v')")
  db.close()
  assert.equal(inspect().fixed, false)
  assert.equal(preview({ action:'address', address:'https://b.example.org' }).status, 'ok')
})

test('an existing 8795 home with a pinned address moves only its port after a bound review', t => {
  const original = { publicUrl:'https://pc.example.org', port:8795, custom:'private', redirectHosts:['example.org'] }
  const { file } = isolated(t, original, original.publicUrl)
  const before = readFileSync(file, 'utf8')
  assert.equal(inspect().port, 8795)
  assert.equal(inspect().pinned, true)

  const request = { action:'port', port:24026 }
  const plan = preview(request)
  assert.equal(plan.status, 'ok')
  assert.equal(plan.previous, 8795)
  assert.equal(plan.port, 24026)
  assert.equal(plan.address, 'https://pc.example.org')
  assert.equal(plan.pinned, true)
  assert.match(plan.revision, /^[\w-]{43}$/)
  assert.doesNotMatch(JSON.stringify(plan), /private|redirectHosts/)
  // A preview changes nothing; an apply without the reviewed revision is not accepted.
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(apply(request).status, 'invalid')
  assert.equal(apply({ ...request, port:24027 }, plan.revision).status, 'stale')
  assert.equal(readFileSync(file, 'utf8'), before)

  assert.equal(apply(request, plan.revision).applied, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...original, port:24026 })
  const after = inspect()
  assert.equal(after.port, 24026)
  assert.equal(after.endpoint, 'https://pc.example.org/mcp')
  assert.equal(after.configured, true)
  // The same revision cannot be replayed, and the new port is now the current one.
  assert.equal(apply(request, plan.revision).status, 'unchanged')
  assert.equal(preview(request).status, 'unchanged')
})

test('a reviewed port change is refused after the settings file changes', t => {
  const { file } = isolated(t, { port:8795, note:'one' })
  const plan = preview({ action:'port', port:24026 })
  writeFileSync(file, JSON.stringify({ port:8795, note:'two' }))
  assert.equal(apply({ action:'port', port:24026 }, plan.revision).status, 'stale')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port:8795, note:'two' })
})

test('a home without config.json gets only the port key', t => {
  const { file } = isolated(t)
  const plan = preview({ action:'port', port:24027 })
  assert.equal(plan.previous, 24026)
  assert.equal(plan.address, undefined)
  assert.equal(plan.pinned, false)
  assert.equal(apply({ action:'port', port:24027 }, plan.revision).applied, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { port:24027 })
})

test('ports outside 1024..65535, the manager port, the current port and malformed input are refused', t => {
  const { file } = isolated(t, { port:8795 })
  const before = readFileSync(file, 'utf8')
  const status = (port: unknown, extra = {}) => preview({ action:'port', port, ...extra }).status
  assert.equal(status(80), 'port')
  assert.equal(status(1023), 'port')
  assert.equal(status(1024), 'ok')
  assert.equal(status(65535), 'ok')
  assert.equal(status(65536), 'invalid')
  assert.equal(status(0), 'invalid')
  assert.equal(status(24026.5), 'invalid')
  assert.equal(status('24026'), 'invalid')
  assert.equal(status(reservedPort), 'reserved')
  assert.equal(status(8795), 'unchanged')
  assert.equal(status(24026, { publicUrl:'https://other.example' }), 'invalid')
  assert.equal(manageConnection('inspect', { action:'port', port:24026 }).status, 'invalid')
  writeFileSync(file, '{broken')
  assert.equal(status(24026), 'config')
  assert.equal(readFileSync(file, 'utf8'), '{broken')
  writeFileSync(file, before)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('the port cannot change while accepting connections or while a server of this home is running', async t => {
  const { home, file } = isolated(t, { port:8795 })
  const before = readFileSync(file, 'utf8')
  const plan = preview({ action:'port', port:24026 })
  assert.equal(plan.status, 'ok')

  const db = openDatabase()
  enrollment(db, Date.now() + 300_000)
  db.close()
  assert.equal(preview({ action:'port', port:24026 }).status, 'running')
  assert.notEqual(apply({ action:'port', port:24026 }, plan.revision).status, 'ok')
  const closing = openDatabase()
  enrollment(closing)
  closing.close()

  // A router mark of this home, as a starting or restarting server leaves it, also blocks the change.
  const boot = 'forward-port-test'
  const pipe = await mark(markPrefix(home) + 'router-' + boot)
  t.after(() => new Promise<void>(done => pipe.close(() => done())))
  assert.equal(preview({ action:'port', port:24026 }).status, 'running')
  assert.equal(apply({ action:'port', port:24026 }, plan.revision).status, 'running')

  // A live router: heartbeat from this process with the matching mark.
  const live = openDatabase()
  const now = Date.now()
  live.prepare('INSERT INTO router (id,boot,pid,started,heartbeat,completed,workers,ended) VALUES (1,?,?,?,?,0,0,0)')
    .run(boot, process.pid, now, now)
  live.close()
  assert.equal(inspect().live, true)
  assert.equal(preview({ action:'port', port:24026 }).status, 'running')
  assert.equal(readFileSync(file, 'utf8'), before)
})

// The owner changes only the MCP server's local port from the web manager. Each test uses its own temporary
// Ilson home; nothing here reads or writes the real settings, starts a server or touches any forwarding.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { manageConnection, reservedPort } from '../src/connection-management.ts'
import { markPrefix, mark } from '../src/marks.ts'
import { enrollment, openDatabase, pinIssuer } from '../src/state.ts'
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

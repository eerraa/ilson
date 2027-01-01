// Reconnecting a connection and moving all of them to another public address, against real routers in a temporary home.
// Judged by what the server answers to a client and by what is stored.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { listDetails, manageConnection } from '../src/connection-management.ts'
import { observeGuidance, sendGuidance } from '../src/core/guidance-store.ts'
import { setHarnessMode } from '../src/core/connection-guide.ts'
import { setSync } from '../src/core/sync-store.ts'
import { startRouter } from '../src/router.ts'
import { config, hash, openDatabase } from '../src/state.ts'
import { callback, registration, setup, verifier } from './fixture.ts'
import { mcpCall } from './mcp-call.ts'

type Reply = Record<string, any>
type Tokens = { access_token: string, refresh_token: string }
const inspect = (): Reply => manageConnection('inspect', { action: 'inspect' })
const preview = (input: object): Reply => manageConnection('preview', input)
const apply = (input: object, revision = preview(input).revision): Reply => manageConnection('apply', { ...input, revision })
const done = (reply: Reply) => { assert.deepEqual([reply.status, reply.applied], ['ok', true]); return reply }
const details = (key: string): Reply => manageConnection('inspect', { action: 'details', key })
const read = <T>(action: (db: DatabaseSync) => T) => { const db = openDatabase(); try { return action(db) } finally { db.close() } }
const keyOf = (id: string) => hash(id).slice(0, 12)
const old = 'https://old.example.com', next = 'https://pc.example.ts.net'

async function start(t: TestContext, act: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const f = await prepare(t)
  // The fixture removes the folder afterwards, so its last run has to be over.
  try { await act(f) } finally { await f.down() }
}

async function prepare(t: TestContext) {
  const f = await setup(t, false, undefined, { shells: { powershell: null, bash: null }, custom: 'kept' }, false, Date.now, old)
  const profile = process.env.USERPROFILE
  process.env.USERPROFILE = f.root
  const project = join(f.root, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'test.txt'), 'original')
  let router: { http: typeof f.http, closed: Promise<void> } = f
  const down = async () => {
    if (!router.http.listening) return
    router.http.close()
    router.http.closeAllConnections()
    await router.closed
  }
  // The same port, so that every helper of the fixture reaches the new run.
  const up = async () => {
    router = await startRouter({ port: Number(new URL(f.url).port) })
    // The client in this process still holds connections to the run before.
    for (let ok = 0; ok < 5;) await f.get('/').then(() => { ok++ }, () => { ok = 0 })
  }
  t.after(() => { process.env.USERPROFILE = profile })
  const call = async (access: string, name = 'pc_read', args: object = { path: 'test.txt' }) => {
    const reply = await f.mcp(access, mcpCall('tools/call', { name, arguments: args, _meta: { 'openai/session': 'one' } }))
    return { status: reply.status, text: await reply.text() }
  }
  const client = async () => {
    done(inspect().until ? { status: 'ok', applied: true } : apply({ action: 'open' }))
    const reply = await f.post('/register', JSON.stringify(registration), { 'Content-Type': 'application/json' })
    assert.equal(reply.status, 201)
    return (await reply.json() as { client_id: string }).client_id
  }
  const request = async () => { const id = await client(); return { client: id, ...await f.attempt(id) } }
  async function signIn(page: Awaited<ReturnType<typeof request>>) {
    const code = new URL((await page.complete()).headers.get('location')!).searchParams.get('code')!
    const reply = await f.form({ client_id: page.client, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier })
    assert.equal(reply.status, 200)
    return { client: page.client, ...await reply.json() as Tokens }
  }
  async function connect(label: string, limits: object = { preset: 'full', write: false, commands: 'none' }) {
    const page = await request()
    const { connection: key } = done(apply({ action: 'approve', key: page.request, label, folders: [project], ...limits }))
    const id = read(db => String(db.prepare('SELECT id FROM connections WHERE label=? AND NOT revoked').get(label)!.id))
    return { id, key: key as string, ...await signIn(page) }
  }
  const renew = (c: Tokens & { client: string }) =>
    f.form({ grant_type: 'refresh_token', client_id: c.client, refresh_token: c.refresh_token })
  async function reconnect(key: string) {
    const page = await request()
    done(apply({ action: 'reconnect', key: page.request, connection: key, kept: details(key).kept }))
    return signIn(page)
  }
  return { ...f, project, down, up, call, client, request, signIn, connect, renew, reconnect }
}

// Everything stored apart from sign-ins, what a running server or a clock writes, and the address itself.
function stored(home: string) {
  const skip = new Set(['tokens', 'attempts', 'clients', 'issuer', 'address_move', 'router', 'numbers', 'flags', 'manager_tasks'])
  const rows = read(db => ({
    tables: Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => String(r.name))
      .filter(name => !skip.has(name)).map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
        .map(row => { const { client, held_client, ...rest } = row; return rest })])),
    choices: db.prepare("SELECT name,value FROM numbers WHERE name GLOB 'harness-mode:*' OR name GLOB 'edition:*' ORDER BY name").all(),
    flags: db.prepare("SELECT name FROM flags WHERE name GLOB '*:*' AND name NOT GLOB 'harness-guide:*' ORDER BY name").all(),
  }))
  const files = (readdirSync(join(home, 'agents'), { recursive: true }) as string[]).map(String).filter(name => /journal\.db$|\.txt$/.test(name)).sort()
  return JSON.parse(JSON.stringify({ rows, files }))
}

test('a move keeps connections, permissions, choices and records, ends the old sign-ins and brings them back on undo', t => start(t, async f => {
  const a = await f.connect('dot1'), b = await f.connect('dot2', { write: true, commands: 'all' })
  await f.run('grant', 'add', 'dot2', 'reader', '--folder', f.project, '--write')
  done(apply({ action: 'memo', key: a.key, before: '', memo: 'work account' }))
  read(db => {
    setHarnessMode(db, a.id, 'off')
    setSync(db, a.id, { skillMode: 'custom', mcpMode: 'off', excludeSkills: ['one'], excludeMcp: [] })
    observeGuidance(db, a.id, join(f.project, 'AGENTS.md'), hash('x'), Date.now())
    const [row] = db.prepare('SELECT * FROM project_guidance').all()
    if (row) sendGuidance(db, a.id, String(row.id ?? ''), false)
  })
  assert.match((await f.call(a.access_token)).text, /original/)
  writeFileSync(join(f.home, 'agents', a.id, 'record.txt'), 'kept')
  // A request that was allowed at the old address but has not finished there.
  const open = await f.request()
  done(apply({ action: 'approve', key: open.request, label: 'late', folders: [], preset: undefined, write: false, commands: 'none' }))
  const code = new URL((await open.complete()).headers.get('location')!).searchParams.get('code')!

  const move = { action: 'address', address: next }
  assert.equal(preview(move).status, 'running')
  await f.down()
  const before = stored(f.home), plan = preview(move)
  for (const table of ['grants', 'execution_policy', 'connection_sync', 'project_guidance']) assert.ok(before.rows.tables[table].length, table)
  assert.equal(before.rows.choices.length > 0 && before.files.some((name: string) => name.endsWith('journal.db')), true)
  assert.deepEqual([plan.previous, plan.address, plan.connections], [old, next, ['dot1', 'dot2', 'late']])
  assert.equal(inspect().move, null)
  done(apply(move, plan.revision))
  assert.deepEqual(stored(f.home), before)
  assert.deepEqual(inspect().move, { previous: old, next, waiting: ['dot1', 'dot2'] })
  assert.equal(JSON.parse(readFileSync(join(f.home, 'config.json'), 'utf8')).custom, 'kept')
  // The copy holds the state before the move.
  const [folder] = readdirSync(join(f.home, 'backups'))
  assert.equal(JSON.parse(readFileSync(join(f.home, 'backups', folder!, 'config.json'), 'utf8')).publicUrl, old)
  const copy = new DatabaseSync(join(f.home, 'backups', folder!, 'state.db'), { readOnly: true })
  try {
    assert.equal(copy.prepare('SELECT origin FROM issuer').get()!.origin, old)
    assert.equal(copy.prepare("SELECT count(*) AS n FROM tokens WHERE kind='refresh'").get()!.n, 2)
  } finally { copy.close() }

  await f.up()
  // Nothing issued at the old address is accepted at the new one: no access, no renewal, no code.
  for (const c of [a, b]) {
    assert.equal((await f.call(c.access_token)).status, 401)
    assert.equal((await f.renew(c)).status, 400)
  }
  assert.equal((await f.form({ client_id: open.client, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier })).status, 400)
  assert.equal(details(a.key).signedIn, false)

  const again = await f.reconnect(a.key)
  assert.equal(details(a.key).signedIn, true)
  assert.match((await f.call(again.access_token)).text, /original/)
  assert.deepEqual(inspect().move.waiting, ['dot2'])
  const { rows } = stored(f.home)
  assert.deepEqual(rows.tables.execution_policy, before.rows.tables.execution_policy)
  assert.deepEqual(rows.tables.connection_sync, before.rows.tables.connection_sync)
  assert.deepEqual(rows.tables.grants, before.rows.tables.grants)
  assert.deepEqual(rows.choices, before.rows.choices)
  assert.equal(details(a.key).memo, 'work account')
  assert.equal(readFileSync(join(f.home, 'agents', a.id, 'record.txt'), 'utf8'), 'kept')
  assert.ok((await (await f.renew(again)).json() as Tokens).refresh_token)
  const added = await f.connect('dot3')

  assert.equal(preview({ action: 'undo' }).status, 'running')
  // A second move first needs an end of this one.
  await f.down()
  assert.equal(preview({ action: 'address', address: 'https://third.example.com' }).status, 'moving')
  assert.throws(() => config('https://third.example.com'), { code: 'issuer_mismatch' })
  done(apply({ action: 'undo' }))
  assert.equal(inspect().move, null)
  assert.equal(config().publicUrl, old)
  await f.up()
  // The old sign-ins work again as they were, also that of the connection reconnected in between, and the new ones do not.
  for (const c of [a, b]) {
    assert.equal((await f.call(c.access_token, 'pc_read', c === b ? { agent: 'reader', path: 'test.txt' } : undefined)).status, 200)
    assert.equal((await f.renew(c)).status, 200)
  }
  for (const c of [again, added]) assert.equal((await f.call(c.access_token)).status, 401)
  assert.equal((await f.renew(again)).status, 400)
  assert.deepEqual([...listDetails()].map(([key, v]) => [key, v.signedIn]).slice(0, 2), [[a.key, true], [b.key, true]])
  assert.equal(details(added.key).signedIn, false)
  assert.match((await f.call((await f.reconnect(added.key)).access_token)).text, /original/)
}))

test('after finishing there is no way back, and a connection that waits can still sign in', t => start(t, async f => {
  const a = await f.connect('dot1'), b = await f.connect('dot2')
  await f.down()
  done(apply({ action: 'address', address: next }))
  await f.up()
  const again = await f.reconnect(a.key)
  // Finishing needs no restart.
  assert.deepEqual(preview({ action: 'finish' }).waiting, ['dot2'])
  done(apply({ action: 'finish' }))
  assert.equal(read(db => db.prepare("SELECT count(*) AS n FROM tokens WHERE kind LIKE 'held%'").get()!.n), 0)
  assert.equal(read(db => db.prepare('SELECT count(*) AS n FROM connections WHERE held_client IS NOT NULL').get()!.n), 0)
  assert.equal((await f.call(again.access_token)).status, 200)
  assert.match((await f.call((await f.reconnect(b.key)).access_token)).text, /original/)
  await f.down()
  for (const action of ['undo', 'finish']) assert.equal(preview({ action }).status, 'stale')
  // Going back is a move of its own, and brings no old sign-in with it.
  done(apply({ action: 'address', address: old }))
  await f.up()
  for (const c of [a, b, again]) assert.equal((await f.call(c.access_token)).status, 401)
}))

test('a home used only on this PC moves to a public address and back to none', t => start(t, async f => {
  const a = await f.connect('dot1'), local = 'http://127.0.0.1:1'
  await f.down()
  read(db => db.prepare('UPDATE issuer SET origin=?').run(local))
  writeFileSync(join(f.home, 'config.json'), readFileSync(join(f.home, 'config.json'), 'utf8').replace(old, ''). replace('"publicUrl": "",', ''))
  assert.equal(config().publicUrl, undefined)
  done(apply({ action: 'address', address: next }))
  assert.deepEqual([inspect().move.previous, details(a.key).signedIn], [local, false])
  done(apply({ action: 'undo' }))
  assert.deepEqual([config().publicUrl, inspect().move, details(a.key).signedIn], [undefined, null, true])
}))

test('reconnecting a connection that is signed in ends that sign-in only when the owner allows the new one', t => start(t, async f => {
  const a = await f.connect('dot1')
  const page = await f.request(), input = { action: 'reconnect', key: page.request, connection: a.key, kept: details(a.key).kept }
  const plan = preview(input)
  assert.equal(plan.status, 'ok')
  assert.equal((await f.call(a.access_token)).status, 200)
  done(apply(input, plan.revision))
  assert.equal((await f.call(a.access_token)).status, 401)
  assert.equal((await f.renew(a)).status, 400)
  assert.match((await f.call((await f.signIn(page)).access_token)).text, /original/)
  assert.equal(read(db => db.prepare('SELECT count(*) AS n FROM connections').get()!.n), 1)
}))

test('only the owner gives a request to a connection', t => start(t, async f => {
  const a = await f.connect('dot1')
  const row = () => read(db => ({ ...db.prepare('SELECT * FROM connections WHERE id=?').get(a.id)! }))
  const before = row()
  const own = await f.request()
  const input = (page: { request: string }) => ({ action: 'reconnect', key: page.request, connection: a.key, kept: details(a.key).kept })
  // The client's sign-in ends by itself after thirty days without use.
  read(db => db.exec('UPDATE tokens SET expires=1'))
  assert.equal(details(a.key).signedIn, false)
  const stranger = await f.request()
  assert.equal(inspect().items.length, 2)
  assert.deepEqual([await stranger.status(), await own.status()], ['pending', 'pending'])
  assert.deepEqual(row(), before)
  // A permission changed after it was shown has to be looked at again.
  const seen = input(own), plan = preview(seen)
  assert.equal(plan.status, 'ok')
  await f.run('stop')
  await f.run('resume')
  read(db => db.exec("UPDATE execution_policy SET settings=replace(settings,'never','always')"))
  assert.equal(apply(seen, plan.revision).status, 'changed')
  assert.equal(preview({ ...input(own), kept: hash('other') }).status, 'changed')
  assert.equal(preview({ ...input(own), connection: keyOf('unknown') }).status, 'changed')
  done(apply(input(own)))
  // The other request is refused and never held anything.
  assert.equal(await stranger.status(), 'denied')
  assert.equal((await stranger.complete()).headers.get('location'), null)
  assert.equal(inspect().until, null)
  const again = await f.signIn(own)
  assert.equal((await f.call(again.access_token)).status, 200)
  assert.equal(read(db => db.prepare('SELECT count(*) AS n FROM connections').get()!.n), 1)
  assert.deepEqual({ ...row(), client: '' }, { ...before, client: '' })
  // One allowed earlier and left open does not finish after another one.
  read(db => db.exec('UPDATE tokens SET expires=1'))
  const first = await f.request()
  done(apply(input(first)))
  const second = await f.request()
  done(apply(input(second)))
  assert.equal((await first.complete()).headers.get('location'), null)
  await f.signIn(second)
  // An ended connection does not come back.
  await f.run('revoke', a.id)
  const late = await f.request()
  assert.equal(preview(input(late)).status, 'changed')
}))

test('whichever of database and settings a crash leaves behind, the server waits for the owner and nothing old is valid', t => start(t, async f => {
  const file = join(f.home, 'config.json')
  const a = await f.connect('dot1')
  await f.down()
  const settings = readFileSync(file, 'utf8')
  const refused = () => assert.rejects(startRouter({ port: 0 }), /different issuer/)

  // The settings changed, the database did not.
  writeFileSync(file, settings.replace(old, next))
  await refused()
  assert.deepEqual([inspect().fixed, inspect().configured, inspect().move], [true, false, null])
  done(apply({ action: 'address', address: next }))
  assert.equal(inspect().move.next, next)

  // The database changed, the settings did not. Saving the new address again goes on, undoing goes back.
  writeFileSync(file, settings)
  await refused()
  assert.equal(preview({ action: 'finish' }).status, 'pinned')
  done(apply({ action: 'address', address: next }))
  await f.up()
  assert.equal((await f.call(a.access_token)).status, 401)
  await f.down()
  writeFileSync(file, settings)
  done(apply({ action: 'undo' }))
  await f.up()
  assert.equal((await f.call(a.access_token)).status, 200)
  await f.down()

  // Without a copy of the state before it, no move.
  const folder = join(f.home, 'backups')
  const count = readdirSync(folder).length
  assert.equal(count, 1)
  assert.ok(statSync(join(folder, readdirSync(folder)[0]!, 'state.db')).size > 0)
  renameSync(folder, folder + '-old')
  writeFileSync(folder, '')
  assert.equal(apply({ action: 'address', address: next }).status, 'backup')
  assert.equal(readFileSync(file, 'utf8').includes(next), false)
  assert.deepEqual([inspect().move, details(a.key).signedIn], [null, true])
  assert.ok(existsSync(file))
}))

test('settings that the database cannot keep go back too, and the server starts as before', t => start(t, async f => {
  const file = join(f.home, 'config.json')
  const a = await f.connect('dot1')
  await f.down()
  const before = readFileSync(file, 'utf8'), exec = DatabaseSync.prototype.exec
  const fails = <T>(act: () => T) => {
    let full = 0
    const spy = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (sql === 'COMMIT' && readFileSync(file, 'utf8') !== before) { full++; throw new Error('database or disk is full') }
      return exec.call(this, sql)
    })
    try { return act() } finally {
      spy.mock.restore()
      assert.equal(full, 1)
      assert.equal(readFileSync(file, 'utf8'), before)
    }
  }
  for (const input of [{ action: 'address', address: next }, { action: 'port', port: 24999 }]) assert.notEqual(fails(() => apply(input)).status, 'ok')
  assert.deepEqual([inspect().configured, inspect().move], [true, null])
  await f.up()
  assert.equal((await f.call(a.access_token)).status, 200)
  await f.run('revoke', a.id)
  await f.down()
  assert.throws(() => fails(() => config(next)), /disk is full/)
}))

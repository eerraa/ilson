import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { harnessMode, setHarness } from '../src/core/connection-guide.ts'
import { resetLocalSkillCache } from '../src/local-skills.ts'
import { managePolicy } from '../src/policy-management.ts'
import { savePolicy } from '../src/core/policy-store.ts'
import { hash, openDatabase } from '../src/state.ts'
import { manageSync, syncExceptions } from '../src/sync-management.ts'
import { clearSync, getSync, setSync, SyncMalformed, syncCustom } from '../src/core/sync-store.ts'

type Data = Record<string, any>

// A temporary home with a synthetic schema-5 database, local skills and mcp.json. Nothing is started.
function fixture(t:TestContext, initialize = true) {
  const previous = process.env.ILSON_HOME
  const root = mkdtempSync(join(tmpdir(), 'ilson-sync-'))
  const home = join(root, 'home')
  process.env.ILSON_HOME = home
  resetLocalSkillCache()
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:5 })
  })
  const write = (path:string, text:string) => {
    mkdirSync(dirname(path), { recursive:true })
    writeFileSync(path, text)
  }
  const skill = (name:string, body = 'Do the thing.') =>
    write(join(home, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`)
  const servers = (entries:Record<string, unknown>) =>
    write(join(home, 'mcp.json'), JSON.stringify({ mcpServers:entries }))
  if (initialize) {
    const setup = openDatabase()
    setup.prepare("INSERT INTO clients (id,name,redirects,method) VALUES ('client','Example','[]','none')").run()
    setup.close()
  }
  const read = <T>(action:(db:DatabaseSync) => T) => {
    const db = new DatabaseSync(join(home, 'state.db'))
    try { return action(db) } finally { db.close() }
  }
  let count = 0
  function connection(options:{ activated?:number, revoked?:number } = {}) {
    const id = `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`
    read(db => db.prepare('INSERT INTO connections (id,client,label,ceiling,activated,revoked) VALUES (?,?,?,?,?,?)')
      .run(id, 'client', 'conn' + count, JSON.stringify({ folders:[], write:false, commands:'none', programs:[] }),
        options.activated ?? 1, options.revoked ?? 0))
    return { id, key:hash(id).slice(0, 12) }
  }
  const table = () => read(db => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='connection_sync'").get())
  return { root, home, write, skill, servers, read, connection, table }
}

const inspect = async (key:string) => await manageSync('inspect', { action:'sync', key }) as Data
const defaults = { skillMode:'default', mcpMode:'default', excludeSkills:[], excludeMcp:[], harness:'default' }
async function change(key:string, settings:object) {
  const current = await inspect(key)
  assert.equal(current.status, 'ok')
  return { action:'sync', key, baseline:current.baseline, ...defaults, ...settings }
}
const preview = async (input:object) => await manageSync('preview', input) as Data
const apply = async (input:object, revision:string) => await manageSync('apply', { ...input, revision }) as Data
async function save(key:string, settings:object) {
  const input = await change(key, settings)
  const reviewed = await preview(input)
  assert.equal(reviewed.status, 'ok')
  assert.deepEqual(Object.keys(reviewed).sort(), ['revision', 'status'])
  assert.deepEqual(await apply(input, reviewed.revision), { status:'ok', applied:true })
}

function standard(f:ReturnType<typeof fixture>) {
  f.skill('beta')
  f.skill('alpha')
  f.servers({
    files:{ command:join(f.root, 'missing', 'server.exe'), env:{ API_TOKEN:'secret-value-1234' } },
    web:{ url:'https://example.com/mcp', enabled:false },
  })
}

test('inspect follows the PC by default and returns names and flags only', async t => {
  const f = fixture(t)
  standard(f)
  const c = f.connection()
  const result = await inspect(c.key)
  assert.equal(result.status, 'ok')
  assert.match(result.baseline, /^[\w-]{43}$/)
  assert.deepEqual(result.skills, [{ name:'alpha', enabled:true, valid:true }, { name:'beta', enabled:true, valid:true }])
  assert.deepEqual(result.mcp, [{ name:'files', enabled:true, valid:false }, { name:'web', enabled:false, valid:true }])
  assert.equal(result.skillMode, 'default')
  assert.equal(result.mcpMode, 'default')
  assert.deepEqual(result.excludeSkills, [])
  assert.deepEqual(result.excludeMcp, [])
  assert.equal(result.harness, 'default')
  assert.equal(result.effective, true)
  assert.equal(result.global, true)
  assert.equal(result.skillsAvailable, true)
  assert.equal(result.mcpAvailable, true)
  const text = JSON.stringify(result)
  for (const hidden of [f.root, 'secret-value', 'example.com', 'About alpha', 'server.exe'])
    assert.equal(text.includes(hidden), false, hidden)
  // Inspection and the default state never create the table.
  assert.equal(f.table(), false)
  assert.deepEqual(f.read(db => getSync(db, c.id)), { skillMode:'default', mcpMode:'default', excludeSkills:[], excludeMcp:[] })
  assert.equal(f.read(db => syncCustom(db, c.id)), false)

  f.read(db => setHarness(db, false))
  const off = await inspect(c.key)
  assert.equal(off.effective, false)
  assert.equal(off.global, false)
  assert.notEqual(off.baseline, result.baseline)
})

test('an empty home lists nothing and an unreadable mcp.json is unavailable, not empty', async t => {
  const f = fixture(t)
  const c = f.connection()
  const empty = await inspect(c.key)
  assert.equal(empty.status, 'ok')
  assert.deepEqual([empty.skills, empty.mcp, empty.skillsAvailable, empty.mcpAvailable], [[], [], true, true])
  f.write(join(f.home, 'mcp.json'), '{ broken')
  const broken = await inspect(c.key)
  assert.equal(broken.status, 'ok')
  assert.equal(broken.mcpAvailable, false)
  assert.notEqual(broken.baseline, empty.baseline)
})

test('custom exclusions and the harness apply only after review, creating the table on apply', async t => {
  const f = fixture(t)
  standard(f)
  const c = f.connection()
  const other = f.connection()
  const input = await change(c.key, { skillMode:'custom', excludeSkills:['beta', 'alpha'], mcpMode:'off', harness:'off' })
  const reviewed = await preview(input)
  assert.equal(reviewed.status, 'ok')
  assert.equal(f.table(), false)
  assert.equal(f.read(db => harnessMode(db, c.id)), 'default')

  assert.deepEqual(await manageSync('apply', input), { status:'invalid' })
  assert.deepEqual(await manageSync('preview', { ...input, revision:reviewed.revision }), { status:'invalid' })
  assert.deepEqual(await apply(input, 'x'.repeat(43)), { status:'changed' })
  assert.deepEqual(await apply({ ...input, excludeSkills:['alpha'] }, reviewed.revision), { status:'changed' })
  assert.equal(f.table(), false)

  assert.deepEqual(await apply(input, reviewed.revision), { status:'ok', applied:true })
  assert.equal(f.table(), true)
  const stored = f.read(db => getSync(db, c.id))
  assert.deepEqual(stored, { skillMode:'custom', mcpMode:'off', excludeSkills:['alpha', 'beta'], excludeMcp:[] })
  assert.equal(f.read(db => harnessMode(db, c.id)), 'off')
  assert.equal(f.read(db => syncCustom(db, c.id)), true)
  assert.equal(f.read(db => syncCustom(db, other.id)), false)

  const after = await inspect(c.key)
  assert.equal(after.skillMode, 'custom')
  assert.deepEqual(after.excludeSkills, ['alpha', 'beta'])
  assert.equal(after.mcpMode, 'off')
  assert.equal(after.harness, 'off')
  assert.equal(after.effective, false)
  assert.equal(after.global, true)
  // The same baseline was used up: replaying the applied review is stale.
  assert.deepEqual(await apply(input, reviewed.revision), { status:'changed' })

  // The same settings again are unchanged, also through the harness alone.
  assert.deepEqual(await preview(await change(c.key, { skillMode:'custom', excludeSkills:['alpha', 'beta'], mcpMode:'off',
    harness:'off' })), { status:'unchanged' })
  // A harness-only change keeps the other settings.
  await save(c.key, { skillMode:'custom', excludeSkills:['beta', 'alpha'], mcpMode:'off', harness:'on' })
  assert.equal(f.read(db => harnessMode(db, c.id)), 'on')

  // Back to the default removes the row and the harness preference.
  await save(c.key, {})
  assert.equal(f.read(db => db.prepare('SELECT count(*) AS n FROM connection_sync').get()!.n), 0)
  assert.equal(f.read(db => syncCustom(db, c.id)), false)
  assert.equal(f.read(db => harnessMode(db, c.id)), 'default')
})

test('a changed skill, server, setting or global harness makes a review stale', async t => {
  const f = fixture(t)
  standard(f)
  const c = f.connection()
  const input = await change(c.key, { mcpMode:'custom', excludeMcp:['files'] })
  const reviewed = await preview(input)
  assert.equal(reviewed.status, 'ok')

  f.skill('gamma')
  assert.deepEqual(await apply(input, reviewed.revision), { status:'changed' })
  assert.deepEqual(await preview(input), { status:'changed' })

  const second = await change(c.key, { mcpMode:'custom', excludeMcp:['files'] })
  const again = await preview(second)
  f.servers({ files:{ command:join(f.root, 'missing', 'server.exe') }, web:{ url:'https://example.com/mcp' } })
  assert.deepEqual(await apply(second, again.revision), { status:'changed' })

  const third = await change(c.key, { mcpMode:'custom', excludeMcp:['files'] })
  const once = await preview(third)
  f.read(db => setHarness(db, false))
  assert.deepEqual(await apply(third, once.revision), { status:'changed' })

  const fourth = await change(c.key, { mcpMode:'custom', excludeMcp:['files'] })
  const last = await preview(fourth)
  f.read(db => db.prepare("UPDATE connections SET label='renamed' WHERE id=?").run(c.id))
  assert.deepEqual(await apply(fourth, last.revision), { status:'changed' })
  assert.equal(f.table(), false)
})

test('exclusions must name listed items, except stored ones for items that went away', async t => {
  const f = fixture(t)
  standard(f)
  const c = f.connection()
  assert.deepEqual(await preview(await change(c.key, { excludeSkills:['alpha'] })), { status:'invalid' })
  assert.deepEqual(await preview(await change(c.key, { mcpMode:'off', excludeMcp:['web'] })), { status:'invalid' })
  assert.deepEqual(await preview(await change(c.key, { skillMode:'custom', excludeSkills:['unknown'] })), { status:'invalid' })
  assert.deepEqual(await preview(await change(c.key, { skillMode:'custom', excludeSkills:['alpha', 'alpha'] })),
    { status:'invalid' })
  assert.deepEqual(await preview({ ...await change(c.key, {}), extra:true }), { status:'invalid' })
  assert.deepEqual(await preview(await change(c.key, { skillMode:'sometimes' })), { status:'invalid' })
  // A disabled server can still be excluded, so it stays off if it is enabled later.
  await save(c.key, { skillMode:'custom', excludeSkills:['beta'], mcpMode:'custom', excludeMcp:['web'] })

  rmSync(join(f.home, 'skills', 'beta'), { recursive:true })
  resetLocalSkillCache()
  const current = await inspect(c.key)
  assert.deepEqual(current.skills.map((s:Data) => s.name), ['alpha'])
  assert.deepEqual(current.excludeSkills, ['beta'])
  // Kept while missing, then removed. A name never stored and not listed is refused.
  await save(c.key, { skillMode:'custom', excludeSkills:['beta'], mcpMode:'custom', excludeMcp:['web'], harness:'on' })
  assert.deepEqual(await preview(await change(c.key, { skillMode:'custom', excludeSkills:['beta', 'gone'],
    mcpMode:'custom', excludeMcp:['web'], harness:'on' })), { status:'invalid' })
  await save(c.key, { skillMode:'custom', excludeSkills:[], mcpMode:'custom', excludeMcp:['web'], harness:'on' })
  assert.deepEqual(f.read(db => getSync(db, c.id)).excludeSkills, [])
})

test('a missing key in a rowid-less connections table keeps each screen\'s refusal', async t => {
  const f = fixture(t, false)
  mkdirSync(f.home)
  f.read(db => db.exec(`PRAGMA user_version=5;
    CREATE TABLE connections (id TEXT PRIMARY KEY, activated INTEGER, revoked INTEGER) WITHOUT ROWID`))
  const key = 'a'.repeat(12)
  assert.deepEqual(managePolicy('inspect', { action:'policy', key }), { status:'inactive' })
  assert.deepEqual(await inspect(key), { status:'unavailable' })
})

test('only active connections and existing homes are managed', async t => {
  const f = fixture(t)
  const active = f.connection()
  const pending = f.connection({ activated:0 })
  const revoked = f.connection({ revoked:1 })
  assert.equal((await inspect(active.key)).status, 'ok')
  assert.deepEqual(await inspect(pending.key), { status:'inactive' })
  assert.deepEqual(await inspect(revoked.key), { status:'inactive' })
  assert.deepEqual(await inspect('A'.repeat(12)), { status:'inactive' })
  assert.deepEqual(await manageSync('inspect', { action:'sync', key:'short' }), { status:'invalid' })
  assert.deepEqual(await manageSync('inspect', { action:'sync', key:active.key, baseline:'x' }), { status:'invalid' })
  assert.deepEqual(await manageSync('remove', { action:'sync', key:active.key }), { status:'invalid' })
  const input = await change(active.key, { mcpMode:'off' })
  f.read(db => db.prepare('UPDATE connections SET revoked=1 WHERE id=?').run(active.id))
  assert.deepEqual(await preview(input), { status:'inactive' })

  const g = fixture(t, false)
  assert.deepEqual(await inspect(active.key), { status:'uninitialized' })
  assert.equal(existsSync(join(g.home, 'state.db')), false)
})

test('the exceptions are the active connections that do not get everything that is on', async t => {
  const f = fixture(t)
  standard(f)
  const [a, b, c] = [f.connection(), f.connection(), f.connection()]
  f.connection({ activated:0 })
  f.connection({ revoked:1 })
  const exceptions = () => syncExceptions('inspect', { action:'exceptions' })
  const none = { skills:true, mcp:true, policy:false }
  // Without an agent policy a connection has only what was granted to it by hand.
  assert.deepEqual(exceptions(), { status:'ok', items:[a, b, c].map(({ key }, i) => ({ key, label:'conn' + (i + 1), ...none })) })
  for (const { id } of [a, b, c]) f.read(db => savePolicy(db, id, { sandbox:'read-only', approval:'never', projects:[{ path:f.root, dev:'1', ino:'1' }],
    drives:[], agent:'policy-0123456789ab', epoch:'00000000-0000-4000-8000-000000000000' }))
  assert.deepEqual(exceptions(), { status:'ok', items:[] })
  await save(a.key, { skillMode:'custom', excludeSkills:['beta'], harness:'off' })
  await save(b.key, { skillMode:'off', mcpMode:'custom', excludeMcp:['web'] })
  // The harness and an empty list of exclusions leave nothing out.
  await save(c.key, { skillMode:'custom', harness:'off' })
  assert.deepEqual(exceptions(), { status:'ok', items:[{ key:a.key, label:'conn1', skills:['beta'], mcp:[], policy:true },
    { key:b.key, label:'conn2', skills:true, mcp:['web'], policy:true }] })
  // A record that cannot be read is no sign that everything arrives.
  f.read(db => db.prepare('UPDATE connection_sync SET settings=? WHERE connection=?').run('{', c.id))
  assert.deepEqual(exceptions(), { status:'unavailable' })
  assert.deepEqual(syncExceptions('inspect', { action:'exceptions', key:a.key }), { status:'invalid' })
  assert.deepEqual(syncExceptions('apply', { action:'exceptions' }), { status:'invalid' })
  fixture(t, false)
  assert.deepEqual(exceptions(), { status:'uninitialized' })
})

test('a malformed record is refused, never read as default', async t => {
  const f = fixture(t)
  const c = f.connection()
  await save(c.key, { mcpMode:'off' })
  for (const settings of ['{', JSON.stringify({ skillMode:'default', mcpMode:'off', excludeSkills:[], excludeMcp:[], harness:'on' }),
    JSON.stringify({ skillMode:'off', mcpMode:'default', excludeSkills:['x'], excludeMcp:[] }),
    JSON.stringify({ skillMode:'always', mcpMode:'default', excludeSkills:[], excludeMcp:[] })]) {
    f.read(db => db.prepare('UPDATE connection_sync SET settings=? WHERE connection=?').run(settings, c.id))
    assert.deepEqual(await inspect(c.key), { status:'malformed' })
    assert.throws(() => f.read(db => getSync(db, c.id)), SyncMalformed)
    assert.throws(() => f.read(db => syncCustom(db, c.id)), SyncMalformed)
  }
  assert.throws(() => f.read(db => setSync(db, c.id,
    { skillMode:'off', mcpMode:'default', excludeSkills:['x'], excludeMcp:[] })), SyncMalformed)
  // Reset and revoke remove the record and the harness preference.
  f.read(db => clearSync(db, c.id))
  assert.equal((await inspect(c.key)).skillMode, 'default')
})

test('the store writes no table for defaults and clears without creating one', t => {
  const f = fixture(t)
  const c = f.connection()
  f.read(db => {
    setSync(db, c.id, { skillMode:'default', mcpMode:'default', excludeSkills:[], excludeMcp:[] })
    clearSync(db, c.id)
  })
  assert.equal(f.table(), false)
  f.read(db => {
    setSync(db, c.id, { skillMode:'custom', mcpMode:'default', excludeSkills:['b', 'a'], excludeMcp:[] })
    assert.deepEqual(getSync(db, c.id).excludeSkills, ['a', 'b'])
    db.prepare("INSERT OR REPLACE INTO numbers VALUES (?,1)").run('harness-mode:' + c.id)
    clearSync(db, c.id)
    assert.deepEqual(getSync(db, c.id), { skillMode:'default', mcpMode:'default', excludeSkills:[], excludeMcp:[] })
    assert.equal(harnessMode(db, c.id), 'default')
    assert.equal(syncCustom(db, c.id), false)
  })
})

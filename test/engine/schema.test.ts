import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { queueCleanup } from '../../src/connection-cleanup.ts'
import { observeGuidance } from '../../src/core/guidance-store.ts'
import { authorizeOnce } from '../../src/core/policy-approvals.ts'
import { savePolicy } from '../../src/core/policy-store.ts'
import { addColumns, addedColumns, missingColumns } from '../../src/core/schema.ts'
import { setSync } from '../../src/core/sync-store.ts'
import { grantStopTable } from '../../src/grant-stop.ts'
import { checkPermission } from '../../src/grants.ts'
import { ensureManagedTables, needsManagedTables } from '../../src/harness/managed-schema.ts'
import { managedWrite } from '../../src/harness/managed-store.ts'
import { openManagement, withManagement } from '../../src/management-state.ts'
import { startRouter } from '../../src/router.ts'
import { openDatabase, stopCount, transaction } from '../../src/state.ts'
import { taskMonitor } from '../../src/task-monitor.ts'
import { engine, read } from './fixture.ts'

const id = (n: number) => '00000000-0000-4000-8000-00000000000' + n
const secret = (kind: string, n: number) => `${kind}-${n}`.padEnd(43, 'x')
// Not a planned change: columns of the two kinds an update may add, on the tables that matter most.
const sample = ['clients', 'connections', 'attempts', 'tokens', 'grants', 'managed_bindings', 'managed_budgets'].flatMap(table =>
  [{ table, name: 'sample_note', definition: 'TEXT' }, { table, name: 'sample_kind', definition: "TEXT NOT NULL DEFAULT 'none'" }])

function home(t: TestContext) {
  const previous = process.env.ILSON_HOME
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ilson-schema-')))
  const project = join(root, 'project')
  process.env.ILSON_HOME = join(root, 'home')
  mkdirSync(process.env.ILSON_HOME)
  mkdirSync(project)
  writeFileSync(join(project, read.path), 'original')
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    assert.ok(root.startsWith(realpathSync.native(tmpdir())))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return { project, file: join(process.env.ILSON_HOME, 'state.db') }
}

// The file an installed 0.0.10 left behind.
function released(t: TestContext) {
  const f = home(t)
  const { dev, ino } = statSync(f.project, { bigint: true })
  const sql = readFileSync(join(import.meta.dirname, '../state-0.0.10.sql'), 'utf8')
    .replaceAll('@ROOTJSON@', JSON.stringify(f.project).slice(1, -1)).replaceAll('@ROOT@', f.project)
    .replaceAll('@DEV@', String(dev)).replaceAll('@INO@', String(ino))
  const db = new DatabaseSync(f.file)
  db.exec('PRAGMA foreign_keys=OFF')
  db.exec(sql)
  db.close()
  return f
}

function rows(db: DatabaseSync) {
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => String(row.name))
  return Object.fromEntries(names.map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => ({ ...row }))]))
}
function shape(db: DatabaseSync) {
  const items = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name<>'sqlite_sequence' ORDER BY name").all()
  return Object.fromEntries(items.map(({ type, name, sql }) => [type + ' ' + name,
    { sql: String(sql).replace(/--[^\n]*/g, '').replace(/\s+/g, '').replaceAll('"', ''),
      columns: type === 'table' ? db.prepare('SELECT * FROM pragma_table_info(?)').all(name!).map(row => ({ ...row })) : [] }]))
}
function inspect<T>(file: string, action: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return action(db) } finally { db.close() }
}
function install(columns: typeof sample, t: TestContext) {
  addedColumns.push(...columns)
  t.after(() => { addedColumns.splice(addedColumns.length - columns.length) })
}

// Everything the product creates on demand, made by the current code.
function complete(db: DatabaseSync, project: string) {
  const folder = { path: project, dev: '1', ino: '2' }, now = Date.now()
  transaction(db, () => {
    db.prepare("INSERT INTO clients (id,name,redirects,method) VALUES ('c','x','[]','none')").run()
    db.prepare("INSERT INTO connections (id,client,label,ceiling,activated) VALUES (?,'c','new','{}',1)").run(id(1))
    savePolicy(db, id(1), { sandbox: 'danger-full-access', approval: 'on-request', projects: [{ ...folder, trusted: true }],
      drives: [], agent: 'policy-0123456789ab', epoch: id(8) })
    authorizeOnce(db, id(1), id(8), 'policy-0123456789ab', 'pc_exec', { command: 'example' }, 'command', 'scope', now)
    setSync(db, id(1), { skillMode: 'off', mcpMode: 'custom', excludeSkills: [], excludeMcp: ['example'] })
    observeGuidance(db, id(1), join(project, 'AGENTS.md'), 'digest', now)
    grantStopTable(db)
    queueCleanup(db, '00000000-0000-4000-8000-0000000000aa')
    ensureManagedTables(db)
  })
  taskMonitor(db, 'boot', Date.now).sync()
}

for (const [title, columns] of [['as it is', []], ['with two kinds of added columns', sample]] as const) {
  test('an upgraded 0.0.10 database has the shape of a new one and keeps every row, ' + title, t => {
    install([...columns], t)
    const old = released(t)
    const before = inspect(old.file, rows)
    assert.equal(before.connections!.length, 4)
    assert.equal(before.grants!.length, 3)
    const db = openDatabase()
    // What the first managed write does, without a reconciliation that would act on the old rows.
    if (needsManagedTables(db)) transaction(db, () => ensureManagedTables(db))
    assert.equal(needsManagedTables(db), false)
    assert.deepEqual(missingColumns(db), [])
    const upgraded = shape(db), after = rows(db)
    transaction(db, () => { addColumns(db); ensureManagedTables(db) })
    assert.deepEqual(shape(db), upgraded, 'a second run changes nothing')
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5)
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.close()

    for (const [table, list] of Object.entries(before)) assert.deepEqual(after[table]!.map(row => Object.fromEntries(
      Object.entries(row).filter(([name]) => !columns.some(c => c.table === table && c.name === name)))), list, table)
    for (const { table } of columns) for (const row of after[table]!)
      assert.deepEqual([row.sample_note, row.sample_kind], [null, 'none'], table)

    const fresh = home(t)
    const created = openDatabase()
    complete(created, fresh.project)
    assert.deepEqual(upgraded, shape(created))
    created.close()
  })
}

test('the ChatGPT connections of a 0.0.10 home keep their sign-in and rights after an upgrade', async t => {
  install(sample, t)
  const { project, file } = released(t)
  // A management window may be the first to open the file, even only to look.
  const seen = withManagement(false, 'unavailable', db => ({ missing: missingColumns(db),
    grant: checkPermission(db, id(1), 'main', Date.now(), stopCount(db), true),
    policy: checkPermission(db, id(2), 'policy-0123456789ab', Date.now(), stopCount(db), true) }))
  assert.deepEqual(seen.missing, [])
  assert.equal(seen.grant?.root, project)
  assert.equal(seen.grant?.commands, 'all')
  assert.equal(seen.policy?.root, project)
  const view = openManagement(false, 'unavailable')
  assert.throws(() => view.exec("DELETE FROM flags"), /readonly/)
  view.close()

  writeFileSync(join(process.env.ILSON_HOME!, 'config.json'), JSON.stringify({ publicUrl: 'https://example.com' }))
  const running = await startRouter({ port: 0, now: Date.now })
  try {
    const call = async (token: string, args: object) => {
      const response = await fetch(running.url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pc_read', arguments: args } }) })
      assert.equal(response.status, 200)
      const { result } = await response.json() as { result: { isError: boolean, content: { text: string }[] } }
      return JSON.parse(result.content[0]!.text)
    }
    assert.equal((await call(secret('access', 1), { agent: 'main', ...read })).text, 'original')
    assert.equal((await call(secret('access', 2), read)).text, 'original')
    assert.equal((await call(secret('access', 1), { agent: 'old', ...read })).error.code, 'denied', 'an ended grant stays ended')
    const renewed = await fetch(running.url + '/token', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: secret('refresh', 1), client_id: id(9) }) })
    assert.equal(renewed.status, 200)
    const { access_token } = await renewed.json() as { access_token: string }
    assert.equal((await call(access_token, { agent: 'main', ...read })).text, 'original')
  } finally {
    // Before the home is removed: the workers of this router still use it.
    running.http.close()
    running.http.closeAllConnections()
    await running.closed
  }
  assert.deepEqual(inspect(file, db => rows(db).connections!.map(row => [row.id, row.revoked])),
    [[id(1), 0], [id(2), 0], [id(3), 0], [id(4), 1]])
})

test('sign-in, grants and managed work write named columns, so an added one never stops them', async t => {
  install(sample, t)
  const f = await engine(t, {}, {}, false, Date.now)
  const worker = await (await f.connect()).add('worker')
  assert.equal((await worker.ok('pc_read', read)).text, 'original')
  const db = openDatabase()
  managedWrite(db, Date.now, () => undefined)
  assert.deepEqual(missingColumns(db), [])
  db.close()
})

test('a file of another version is refused without a change', t => {
  install(sample, t)
  const { file } = released(t)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA user_version=6')
  const before = shape(db)
  db.close()
  assert.throws(() => openDatabase(), /Unsupported database/)
  assert.throws(() => withManagement(true, 'unavailable', () => undefined), /unavailable/)
  assert.deepEqual(inspect(file, shape), before)
})

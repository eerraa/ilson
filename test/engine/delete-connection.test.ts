import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { issueManaged, rotateGrant } from '../../src/core/grant-life.ts'
import { grantStopTable } from '../../src/grant-stop.ts'
import { recordClock } from '../../src/grants.ts'
import { observeGuidance } from '../../src/core/guidance-store.ts'
import { setHarnessMode } from '../../src/core/connection-guide.ts'
import { authorizeOnce } from '../../src/core/policy-approvals.ts'
import { savePolicy } from '../../src/core/policy-store.ts'
import { setSync } from '../../src/core/sync-store.ts'
import { hash, openDatabase, transaction } from '../../src/state.ts'
import { ensureManagedTables } from '../../src/harness/managed-schema.ts'
import { dotTables, managedRpc } from '../../src/harness/managed-pi-rpc.ts'
import { taskSnapshot } from '../../src/task-monitor.ts'
import { engine, long, read, until } from './fixture.ts'

type Data = Record<string, any>
const preview = (input: object) => manageConnection('preview', input) as Data
const apply = (input: object, revision = preview(input).revision) =>
  manageConnection('apply', { ...input, revision }) as Data
const keyOf = (id: string) => hash(id).slice(0, 12)
const remove = (id: string) => ({ action:'delete', key:keyOf(id) })
const time = Date.now()
const folder = { path:'C:\\work\\project', dev:'11', ino:'22' }
const ceiling = { folders:[folder], write:true, commands:'all', programs:[] }

// A temporary home with the v5 schema. Connection IDs are real UUIDs, as approveConnection() issues them.
function home(t: TestContext) {
  const previous = process.env.ILSON_HOME
  const root = mkdtempSync(join(tmpdir(), 'ilson-delete-'))
  process.env.ILSON_HOME = join(root, 'home')
  openDatabase().close()
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    assert.ok(root.startsWith(join(tmpdir(), 'ilson-delete-')))
    rmSync(root, { recursive:true, force:true, maxRetries:3 })
  })
  return root
}

function write<T>(action: (db: DatabaseSync) => T) {
  const db = openDatabase()
  try { return transaction(db, () => action(db)) } finally { db.close() }
}

function addClient(db: DatabaseSync) {
  const id = randomUUID()
  db.prepare("INSERT INTO clients VALUES (?, 'Example', '[\"https://example.com/callback\"]', 'none', NULL)").run(id)
  return id
}

function addConnection(db: DatabaseSync, client: string, label: string, state: 'active' | 'inactive' | 'revoked' = 'active') {
  const id = randomUUID()
  db.prepare('INSERT INTO connections (id,client,label,ceiling,activated,revoked) VALUES (?,?,?,?,?,?)')
    .run(id, client, label, JSON.stringify(ceiling), +(state !== 'inactive'), +(state === 'revoked'))
  return id
}

// Every kind of record the product keeps for one connection.
function fill(db: DatabaseSync, id: string, client: string) {
  const live = !db.prepare('SELECT revoked FROM connections WHERE id=?').get(id)!.revoked
  if (live) issueManaged(db, id, 'main', folder, 'full', time, false)
  db.prepare(`INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires)
    VALUES (?,'reader',?,?,?,0,'none','[]',?,?)`).run(id, folder.path, folder.dev, folder.ino, time, time + 3_600_000)
  rotateGrant(db, id, 'reader')
  recordClock(db, id, 'reader', time, time + 3_600_000)
  db.prepare("INSERT INTO flags VALUES (?)").run('programs:' + id + '/reader:' + hash('definitions'))
  db.prepare("INSERT INTO tokens VALUES (?,?,'access',?)").run(hash(randomUUID()), id, time + 3_600_000)
  db.prepare("INSERT INTO tokens VALUES (?,?,'refresh',?)").run(hash(randomUUID()), id, time + 86_400_000)
  const attempt = hash(randomUUID())
  db.prepare(`INSERT INTO attempts (attempt_hash,display_hash,client,redirect,challenge,remote,created,expires,status,connection)
    VALUES (?,?,?,'https://example.com/callback','challenge','192.0.2.1',?,?,'approved',?)`)
    .run(attempt, hash(attempt), client, time, time + 600_000, id)
  const epoch = randomUUID()
  if (live) {
    savePolicy(db, id, { sandbox:'workspace-write', approval:'on-request', projects:[{ ...folder, trusted:false }],
      drives:[], agent:'policy-' + randomUUID().replaceAll('-', '').slice(0, 12), epoch })
    assert.equal(authorizeOnce(db, id, epoch, 'policy', 'pc_exec', { command:'example' }, 'review', 'scope', time), 'pending')
  }
  setSync(db, id, { skillMode:'off', mcpMode:'custom', excludeSkills:[], excludeMcp:['example'] })
  observeGuidance(db, id, join(folder.path, 'AGENTS.md'), hash('guide'), time)
  setHarnessMode(db, id, 'on')
  db.prepare("INSERT INTO numbers VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value=value+1").run('resume:' + id)
  grantStopTable(db)
  db.prepare('INSERT INTO grant_stops (connection,agent,requested,since,boot) VALUES (?,?,1,?,NULL)').run(id, 'reader', time)
  db.exec(`CREATE TABLE IF NOT EXISTS manager_tasks (
    key TEXT PRIMARY KEY, ref TEXT, generation TEXT, connection TEXT, agent TEXT, tool TEXT, target TEXT,
    started INTEGER, ended INTEGER, result TEXT, requested INTEGER DEFAULT 0) STRICT`)
  db.prepare(`INSERT INTO manager_tasks (key,ref,generation,connection,agent,tool,target,started,ended,result)
    VALUES (?,?,'generation',?,'main','pc_exec','target',?,?,'ok')`)
    .run(hash(randomUUID()), 'ref' + randomUUID().slice(0, 5), keyOf(id), time, time + 1)
}

// Global records no deletion may touch.
function globals(db: DatabaseSync, client: string) {
  db.exec("INSERT INTO flags VALUES ('harness-off')")
  db.prepare("INSERT INTO flags VALUES (?)").run('harness-guide:' + randomUUID())
  db.prepare("INSERT INTO numbers VALUES ('enroll_until',?)").run(time + 600_000)
  db.prepare("INSERT INTO numbers VALUES (?,16)").run('harness-revision:' + randomUUID())
  db.prepare("INSERT INTO issuer VALUES (1,'https://example.com')").run()
  const attempt = hash(randomUUID())
  db.prepare(`INSERT INTO attempts (attempt_hash,display_hash,client,redirect,challenge,remote,created,expires)
    VALUES (?,?,?,'https://example.com/callback','challenge','192.0.2.1',?,?)`)
    .run(attempt, hash(attempt), client, time, time + 600_000)
}

function dump(only?: string[]) {
  const db = new DatabaseSync(join(process.env.ILSON_HOME!, 'state.db'), { readOnly:true })
  try {
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => String(row.name))
    return Object.fromEntries(names.filter(name => !only || only.includes(name))
      .map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => ({ ...row }))]))
  } finally { db.close() }
}

const owned = (id: string) => (table: string, row: Data) =>
  JSON.stringify(row).includes(id) || (table === 'manager_tasks' && row.connection === keyOf(id))
const without = (data: Record<string, Data[]>, id: string) =>
  Object.fromEntries(Object.entries(data).map(([table, rows]) => [table, rows.filter(row => !owned(id)(table, row))]))
const count = (data: Record<string, Data[]>, id: string) =>
  Object.entries(data).reduce((sum, [table, rows]) => sum + rows.filter(row => owned(id)(table, row)).length, 0)

function seeded(t: TestContext) {
  home(t)
  return write(db => {
    const client = addClient(db)
    const active = addConnection(db, client, 'active')
    const inactive = addConnection(db, client, 'inactive', 'inactive')
    const revoked = addConnection(db, client, 'revoked', 'revoked')
    const other = addConnection(db, client, 'other')
    for (const id of [active, inactive, revoked, other]) fill(db, id, client)
    globals(db, client)
    return { client, active, inactive, revoked, other }
  })
}

test('deletes every record of one connection and keeps global records, the client and other connections', t => {
  const { client, active, inactive, revoked, other } = seeded(t)
  // Tables of this fixture. A table the file cleanup adds for itself is outside this comparison.
  const tables = Object.keys(dump())
  for (const table of ['tokens','attempts','grants','execution_policy','connection_sync','project_guidance',
    'policy_approvals','grant_stops','manager_tasks','flags','numbers']) assert.ok(tables.includes(table), table)
  const initial = dump(tables)
  for (const id of [active, inactive, revoked, other]) assert.ok(count(initial, id) >= 15, id)

  let before = initial
  for (const id of [active, inactive, revoked]) {
    const review = preview(remove(id))
    assert.equal(review.status, 'ok')
    assert.deepEqual(dump(tables), before, 'preview never writes')
    const result = apply(remove(id), review.revision)
    assert.deepEqual(Object.keys(result).sort(), ['applied','cleanupPending','status'])
    assert.equal(result.status, 'ok')
    assert.equal(result.applied, true)
    assert.equal(typeof result.cleanupPending, 'boolean')
    const after = dump(tables)
    assert.equal(count(after, id), 0)
    assert.deepEqual(after, without(before, id))
    assert.equal(preview(remove(id)).status, 'changed')
    assert.equal(apply(remove(id), review.revision).status, 'changed')
    before = after
  }
  // The client registration stays reusable, including its pending attempt without a connection.
  assert.deepEqual(before.clients!.map(row => row.id), [client])
  assert.equal(before.attempts!.filter(row => row.connection === null).length, 1)
  assert.ok(before.flags!.some(row => row.name === 'harness-off'))
  assert.ok(before.numbers!.some(row => row.name === 'enroll_until'))
  assert.ok(before.numbers!.some(row => row.name === 'stop'))
  assert.deepEqual(before.issuer, initial.issuer)
  assert.equal(count(before, other), count(initial, other))
  const remaining = preview(remove(other))
  assert.equal(remaining.status, 'ok')
  assert.equal(remaining.connection.state, 'active')
})

test('the review has the shape of a revoke review for active, inactive and revoked connections', t => {
  const { active, inactive, revoked } = seeded(t)
  for (const id of [active, inactive]) {
    const revoke = preview({ action:'revoke', key:keyOf(id) })
    const review = preview(remove(id))
    assert.equal(review.status, 'ok')
    assert.match(review.revision, /^[\w-]{43}$/)
    assert.notEqual(review.revision, revoke.revision)
    const { revision: _a, ...rest } = review
    const { revision: _b, ...expected } = revoke
    assert.deepEqual(rest, expected)
  }
  assert.equal(preview(remove(active)).connection.state, 'active')
  assert.equal(preview(remove(inactive)).connection.state, 'inactive')
  // Revoke refuses a revoked connection. Delete reviews it with the same fields.
  assert.equal(preview({ action:'revoke', key:keyOf(revoked) }).status, 'changed')
  const review = preview(remove(revoked))
  assert.equal(review.status, 'ok')
  assert.equal(review.connection.state, 'revoked')
  assert.deepEqual(Object.keys(review).sort(), Object.keys(preview({ action:'revoke', key:keyOf(active) })).sort())
  assert.deepEqual(review.connection.grants.map((g: Data) => g.agent), ['reader'])
  const visible = JSON.stringify([review, preview(remove(active))])
  for (const id of [active, inactive, revoked]) assert.ok(!visible.includes(id))
  assert.ok(!visible.includes('token_hash'))
})

test('a revision is bound to the delete action, the connection and its grants, policy and stored state', t => {
  const { active, other } = seeded(t)
  const input = remove(active)
  const review = preview(input)
  // Malformed requests.
  for (const bad of [
    { ...input, extra:true }, { action:'delete' }, { action:'delete', key:active }, { action:'delete', key:keyOf(active) + 'x' },
    { action:'delete', key:12 }, { ...input, revision:'short' }, { ...input, label:'active' },
  ]) {
    assert.equal(manageConnection('preview', bad).status, 'invalid', JSON.stringify(bad))
    assert.equal(manageConnection('apply', { revision:review.revision, ...bad }).status, 'invalid', JSON.stringify(bad))
  }
  assert.equal(manageConnection('apply', input).status, 'invalid')
  assert.equal(manageConnection('preview', { ...input, revision:review.revision }).status, 'invalid')
  assert.equal(manageConnection('inspect', input).status, 'invalid')
  assert.equal(manageConnection('remove', { ...input, revision:review.revision }).status, 'invalid')
  assert.equal(preview({ action:'delete', key:keyOf(randomUUID()) }).status, 'changed')
  // Other actions and other connections.
  const revoke = preview({ action:'revoke', key:input.key })
  assert.equal(apply(input, revoke.revision).status, 'changed')
  assert.equal(apply({ action:'revoke', key:input.key }, review.revision).status, 'changed')
  assert.equal(apply(remove(other), review.revision).status, 'changed')
  assert.equal(apply(input, hash('forged')).status, 'changed')

  // Token use and clock readings do not change the review. Grants, policy and stored preferences do.
  write(db => {
    db.prepare("INSERT INTO tokens VALUES (?,?,'access',?)").run(hash(randomUUID()), active, time + 1)
    recordClock(db, active, 'reader', time + 5, time + 3_600_000)
  })
  assert.equal(preview(input).revision, review.revision)
  const changes: ((db: DatabaseSync) => void)[] = [
    db => db.prepare("UPDATE grants SET ended=1, reason='ended by owner' WHERE connection=? AND agent='reader'").run(active),
    db => rotateGrant(db, active, 'main', 'full'),
    db => savePolicy(db, active, { sandbox:'read-only', approval:'never', projects:[{ ...folder, trusted:true }], drives:[],
      agent:'policy-0123456789ab', epoch:randomUUID() }),
    db => setSync(db, active, { skillMode:'off', mcpMode:'off', excludeSkills:[], excludeMcp:[] }),
    db => setHarnessMode(db, active, 'off'),
    db => observeGuidance(db, active, join(folder.path, 'AGENTS.md'), hash('changed guide'), time + 1),
    db => db.prepare('UPDATE grant_stops SET acked=1, drained=1 WHERE connection=?').run(active),
    db => db.prepare("UPDATE connections SET label='renamed' WHERE id=?").run(active),
    db => db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify({ ...ceiling, write:false }), active),
    db => db.prepare('UPDATE connections SET revoked=1 WHERE id=?').run(active),
  ]
  let previous = preview(input).revision
  for (const change of changes) {
    write(change)
    assert.equal(apply(input, previous).status, 'changed', String(change))
    const next = preview(input)
    assert.equal(next.status, 'ok')
    assert.notEqual(next.revision, previous, String(change))
    previous = next.revision
  }
  assert.ok(dump().connections!.some(row => row.id === active))
  assert.equal(apply(input, previous).applied, true)
  assert.ok(!dump().connections!.some(row => row.id === active))
})

test('the base schema alone, and every optional table, are handled', t => {
  home(t)
  const { client, bare } = write(db => {
    const client = addClient(db)
    return { client, bare:addConnection(db, client, 'bare') }
  })
  const optional = ['execution_policy','connection_sync','project_guidance','policy_approvals','grant_stops','manager_tasks']
  assert.ok(Object.keys(dump()).every(table => !optional.includes(table)))
  const tables = Object.keys(dump())
  const before = dump(tables)
  assert.equal(apply(remove(bare)).applied, true)
  assert.deepEqual(dump(tables), without(before, bare))
  assert.deepEqual(dump(tables).clients!.map(row => row.id), [client])
})

test('unknown schema variants are refused without removing anything', async t => {
  await t.test('a known table without a connection column', t => {
    home(t)
    const id = write(db => {
      const id = addConnection(db, addClient(db), 'example')
      db.exec('CREATE TABLE manager_tasks (key TEXT PRIMARY KEY, started INTEGER)')
      return id
    })
    const before = dump()
    assert.equal(preview(remove(id)).status, 'unavailable')
    assert.deepEqual(dump(), before)
  })
  await t.test('an unknown table that refers to the connection', t => {
    home(t)
    const { id, other } = write(db => {
      const client = addClient(db)
      const id = addConnection(db, client, 'example'), other = addConnection(db, client, 'other')
      fill(db, id, client)
      return { id, other }
    })
    const valid = preview(remove(id)).revision
    write(db => {
      db.exec('CREATE TABLE future_notes (connection TEXT NOT NULL REFERENCES connections, note TEXT) STRICT')
      db.prepare("INSERT INTO future_notes VALUES (?,'note')").run(id)
    })
    const before = dump()
    assert.equal(preview(remove(id)).status, 'unavailable')
    assert.equal(apply(remove(id), valid).status, 'unavailable')
    assert.deepEqual(dump(), before)
    // A connection without such rows is still deleted.
    assert.equal(apply(remove(other)).applied, true)
  })
  await t.test('an unknown table that refers to a grant', t => {
    home(t)
    const id = write(db => {
      const client = addClient(db)
      const id = addConnection(db, client, 'example')
      fill(db, id, client)
      db.exec(`CREATE TABLE future_grant_notes (connection TEXT NOT NULL, agent TEXT NOT NULL, note TEXT,
        FOREIGN KEY(connection, agent) REFERENCES grants(connection, agent)) STRICT`)
      db.prepare("INSERT INTO future_grant_notes VALUES (?,'reader','note')").run(id)
      return id
    })
    const before = dump()
    assert.equal(preview(remove(id)).status, 'ok')
    assert.equal(apply(remove(id)).status, 'unavailable')
    assert.deepEqual(dump(), before)
  })
  await t.test('an unsupported state version', t => {
    home(t)
    const id = write(db => addConnection(db, addClient(db), 'example'))
    write(db => db.exec('PRAGMA user_version=6'))
    assert.equal(preview(remove(id)).status, 'unavailable')
  })
})

test('a live connection with a running task: the review binds the task and other connections keep working', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const first = await f.connect()
  const other = await f.connect()
  assert.match(first.connection, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const a = await first.add('reader')
  const b = await other.add('reader')
  await b.ok('pc_read', read)
  const key = keyOf(first.connection)
  const input = { action:'delete', key }
  const rows = (table: string, id: string) => {
    const db = openDatabase()
    try { return db.prepare(`SELECT * FROM ${table} WHERE connection=? ORDER BY rowid`).all(id).map(row => ({ ...row })) }
    finally { db.close() }
  }
  const tokens = rows('tokens', other.connection), grants = rows('grants', other.connection)
  assert.equal(tokens.length, 2)
  const idle = preview(input)
  assert.equal(idle.available, true)
  assert.deepEqual(idle.tasks, [])
  const job = await a.ok('pc_exec', long('private-op'))
  await until(() => taskSnapshot().tasks.some(task => task.connection === key && task.result === 'running'))
  assert.equal(apply(input, idle.revision).status, 'changed')
  const review = preview(input)
  assert.equal(review.tasks.length, 1)
  assert.equal(review.tasks[0].tool, 'pc_exec')
  const result = apply(input, review.revision)
  assert.equal(result.applied, true)
  assert.equal(typeof result.cleanupPending, 'boolean')
  const visible = JSON.stringify([idle, review, result])
  for (const value of [first.connection, other.connection, job.job, 'private-op']) assert.ok(!visible.includes(value))
  for (const table of ['tokens', 'grants', 'attempts']) assert.deepEqual(rows(table, first.connection), [])
  const db = openDatabase()
  try { assert.equal(db.prepare('SELECT 1 FROM connections WHERE id=?').get(first.connection), undefined) }
  finally { db.close() }
  assert.deepEqual(rows('tokens', other.connection), tokens)
  assert.deepEqual(rows('grants', other.connection), grants)
  await b.ok('pc_read', read)
  assert.equal(preview(input).status, 'changed')
  assert.equal(preview({ action:'delete', key:keyOf(other.connection) }).status, 'ok')
})

// Every table that names a run or an attempt, found in the schema itself. A table added later is
// filled and checked here without being listed, and one never installed here fails the test.
test('deleting a connection leaves no managed row of its runs in any table', t => {
  const root = home(t)
  const secret = 'C:\\work\\dot-only-folder'
  const settled: Record<string, Record<string, unknown>> = {
    managed_bindings: { status:'revoked', mode:'pi_bridge', verify_mode:'none', required_checks:'[]', trusted_verifiers:'[]',
      parent_run_id:null, verifier_connection:null, verifier_agent:null, exchange_connection:null, exchange_agent:null },
    managed_attempts: { last_seq:2 }, host_events_outbox: { seq:1, acked_at:1, conflict:0, gap:0 },
    host_event_losses: { first_seq:2, last_seq:2 }, managed_checks: { status:'passed' }, managed_acceptance: { status:'cancelled' },
    managed_dot_sessions: { state:'aborted' }, managed_dot_reads: { root:secret, closed:0, created:time },
  }
  // Only this owner record outlives the connection. It holds no connection, folder or event body.
  const kept = ['host_event_losses']
  const blocking = ['managed_activity']
  const { gone, stays } = write(db => {
    const client = addClient(db)
    const pair = { gone:addConnection(db, client, 'gone'), stays:addConnection(db, client, 'stays') }
    db.prepare("INSERT INTO router (id,boot,pid,started,heartbeat,completed,workers,ended) VALUES (1,'boot',1,0,0,0,0,0)").run()
    ensureManagedTables(db)
    dotTables(db)
    managedRpc(db, 'r', 'a', new AbortController().signal)
    return pair
  })
  const db = openDatabase()
  t.after(() => { if (db.isOpen) db.close() })
  const harness = join(import.meta.dirname, '../../src/harness')
  const declared = readdirSync(harness, { recursive:true, encoding:'utf8' }).filter(file => file.endsWith('.ts'))
    .flatMap(file => [...readFileSync(join(harness, file), 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(m => m[1]!))
  const installed = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => String(row.name))
  // The deletion itself installs the lock cleanup list.
  assert.deepEqual(declared.filter(name => !installed.includes(name)), ['managed_lock_cleanup'])
  const columns = (table: string) => db.prepare('SELECT * FROM pragma_table_info(?)').all(table) as
    { name: string, type: string, notnull: number, pk: number }[]
  const tables = installed.filter(name => columns(name).some(c => c.name === 'run_id' || c.name === 'attempt_id'))
    .sort((a, b) => Number(b === 'managed_bindings') - Number(a === 'managed_bindings'))
  assert.ok(tables.includes('managed_dot_calls') && tables.length > 15)
  db.exec('PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON')
  const insert = (table: string, run: string, id: string) => {
    const values: Record<string, unknown> = {}
    for (const c of columns(table)) values[c.name] = settled[table] && c.name in settled[table]! ? settled[table]![c.name] :
      c.name === 'run_id' ? run : c.name === 'attempt_id' ? 'attempt-' + run : c.name === 'connection' ? id :
      c.type === 'INTEGER' ? c.pk ? null : 1 : c.notnull || c.pk ? c.name + '-' + run : null
    db.prepare(`INSERT INTO ${table} (${Object.keys(values)}) VALUES (${Object.keys(values).map(() => '?')})`)
      .run(...Object.values(values) as string[])
  }
  for (const table of tables) if (!blocking.includes(table)) {
    insert(table, 'run-gone', gone)
    insert(table, 'run-stays', stays)
  }
  // Left behind by a version that deleted the run but not its reads.
  insert('managed_dot_reads', 'run-orphan', gone)
  const rows = (run: string) => Object.fromEntries(tables.map(table => {
    const names = columns(table).map(c => c.name)
    const where = names.includes('run_id') ? "run_id='" + run + "'" : "attempt_id='attempt-" + run + "'"
    return [table, db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all().map(row => ({ ...row }))]
  }))
  const other = rows('run-stays')
  for (const table of tables) assert.equal(other[table]!.length, blocking.includes(table) ? 0 : 1, table)

  for (const table of blocking) {
    insert(table, 'run-gone', gone)
    assert.equal(apply(remove(gone)).status, 'unavailable', table)
    db.exec('DELETE FROM ' + table)
  }
  assert.equal(apply(remove(gone)).status, 'ok')
  for (const [table, left] of Object.entries(rows('run-gone')))
    assert.equal(left.length, kept.includes(table) ? 1 : 0, table + ' keeps a row of a deleted run')
  assert.equal(rows('run-orphan').managed_dot_reads!.length, 0)
  assert.deepEqual(rows('run-stays'), other)
  assert.ok(!JSON.stringify(rows('run-gone')).includes(gone))
  db.prepare("DELETE FROM managed_dot_reads WHERE run_id='run-stays'").run()
  db.close()
  assert.ok(!JSON.stringify(dump()).includes(JSON.stringify(secret).slice(1, -1)), 'the folder path is gone')
  assert.ok(root)
})

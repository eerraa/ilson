import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { managePreferences } from '../src/connection-preferences.ts'
import { connectionGuide, harnessEnabled, initializeGuide, setHarness } from '../src/core/connection-guide.ts'
import { hash, openDatabase, type Ceiling } from '../src/state.ts'

type Data = Record<string, any>
const time = 1_800_000_000_000
const now = () => time

// A temporary home with a synthetic schema-5 database. No router, no live configuration.
function fixture(t: TestContext) {
  const previous = process.env.ILSON_HOME
  const root = mkdtempSync(join(tmpdir(), 'ilson-preferences-'))
  process.env.ILSON_HOME = join(root, 'home')
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:3 })
  })
  const folder = (name: string) => {
    const path = join(root, name)
    mkdirSync(path)
    return path
  }
  const setup = openDatabase()
  setup.prepare("INSERT INTO clients (id,name,redirects,method) VALUES ('client','Example','[]','none')").run()
  setup.close()
  const db = () => new DatabaseSync(join(root, 'home', 'state.db'))
  const read = <T>(action: (db: DatabaseSync) => T) => {
    const handle = db()
    try { return action(handle) } finally { handle.close() }
  }
  let count = 0
  function connection(folders: string[], options: { write?: boolean, activated?: number } = {}) {
    const id = `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`
    const ceiling: Ceiling = { folders:folders.map(path => {
      const real = realpathSync.native(path)
      const { dev, ino } = statSync(real, { bigint:true })
      return { path:real, dev:String(dev), ino:String(ino) }
    }), write:options.write ?? false, commands:'none', programs:[] }
    read(h => h.prepare('INSERT INTO connections (id,client,label,ceiling,activated) VALUES (?,?,?,?,?)')
      .run(id, 'client', 'conn' + count, JSON.stringify(ceiling), options.activated ?? 1))
    return { id, key:hash(id).slice(0, 12), ceiling }
  }
  function grant(id: string, agent: string, folder: Ceiling['folders'][number]) {
    read(h => h.prepare(`INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires)
      VALUES (?,?,?,?,?,0,'none','[]',?,?)`).run(id, agent, folder.path, folder.dev, folder.ino, time, time + 3600_000))
  }
  const ceiling = (id: string): Ceiling =>
    JSON.parse(String(read(h => h.prepare('SELECT ceiling FROM connections WHERE id=?').get(id))!.ceiling))
  const grants = (id: string) => read(h => h.prepare('SELECT * FROM grants WHERE connection=? ORDER BY rowid').all(id))
  return { root, folder, read, connection, grant, ceiling, grants }
}

const inspect = (key: string) => managePreferences('inspect', { action:'preferences', key }, now) as Data
const preview = (input: object) => managePreferences('preview', input, now) as Data
const apply = (input: object, revision: string) => managePreferences('apply', { ...input, revision }, now) as Data
const trust = (key: string, folder: string | null, agent?: string) =>
  ({ action:'trust', key, baseline:inspect(key).baseline, folder, ...(agent ? { agent } : {}) })

test('trust adds a lasting read and write agent, widens only this ceiling and keeps other grants', t => {
  const f = fixture(t)
  const a = f.folder('a'), b = f.folder('b')
  const c = f.connection([a])
  const other = f.connection([a])
  f.grant(c.id, 'reader', c.ceiling.folders[0]!)
  const otherBefore = { ceiling:f.ceiling(other.id), grants:f.grants(other.id) }
  const readerBefore = f.grants(c.id)[0]

  const first = inspect(c.key)
  assert.equal(first.status, 'ok')
  assert.deepEqual(first.folders, c.ceiling.folders.map(x => x.path))
  assert.deepEqual(first.trusted, [])
  assert.equal(first.harness, 'default')
  assert.equal(first.effective, true)
  assert.equal(first.global, true)
  assert.match(first.baseline, /^[\w-]{43}$/)

  const input = trust(c.key, b)
  const plan = preview(input)
  assert.equal(plan.status, 'ok')
  assert.equal(plan.agent, 'trusted-1')
  assert.equal(plan.previous, null)
  assert.equal(plan.addsFolder, true)
  assert.equal(plan.enablesWrite, true)
  assert.equal(plan.running, 0)
  assert.equal(apply(input, plan.revision).applied, true)
  // The same review cannot be applied twice: the baseline changed.
  assert.equal(apply(input, plan.revision).status, 'changed')

  const after = inspect(c.key)
  assert.equal(after.trusted.length, 1)
  assert.equal(after.trusted[0].agent, 'trusted-1')
  const next = f.ceiling(c.id)
  assert.equal(next.write, true)
  assert.equal(next.commands, 'none')
  assert.equal(next.folders.length, 2)
  assert.deepEqual(next.folders[0], c.ceiling.folders[0])
  const rows = f.grants(c.id)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], readerBefore)
  assert.equal(rows[1]!.write, 1)
  assert.equal(rows[1]!.commands, 'none')
  assert.deepEqual({ ceiling:f.ceiling(other.id), grants:f.grants(other.id) }, otherBefore)

  // A folder already in the ceiling with write access needs no ceiling change.
  const second = preview(trust(c.key, a))
  assert.equal(second.agent, 'trusted-2')
  assert.equal(second.addsFolder, false)
  assert.equal(second.enablesWrite, false)
  assert.equal(preview(trust(c.key, b)).status, 'duplicateFolder')
  assert.equal(preview(trust(c.key, b + '/.')).status, 'duplicateFolder')
})

test('reviews are stale after any change and bind the exact connection', t => {
  const f = fixture(t)
  const a = f.folder('a'), b = f.folder('b')
  const c = f.connection([a])
  const other = f.connection([a])
  const input = trust(c.key, b)
  const plan = preview(input)
  // Another review applied in between changes the baseline.
  const guide = { action:'guide', key:c.key, baseline:input.baseline, harness:'off' }
  assert.equal(apply(guide, preview(guide).revision).applied, true)
  assert.equal(apply(input, plan.revision).status, 'changed')
  assert.equal(preview(input).status, 'changed')
  // A review of one connection never applies to another.
  const fresh = trust(c.key, b)
  const reviewed = preview(fresh)
  assert.equal(apply({ ...fresh, key:other.key }, reviewed.revision).status, 'changed')
  assert.equal(apply({ ...fresh, folder:a }, reviewed.revision).status, 'changed')
  assert.equal(apply({ ...trust(other.key, b) }, reviewed.revision).status, 'changed')
  assert.equal(inspect(other.key).trusted.length, 0)
  // A grant change made elsewhere also invalidates the review.
  f.grant(c.id, 'reader', c.ceiling.folders[0]!)
  assert.equal(apply(fresh, reviewed.revision).status, 'changed')
  assert.deepEqual(f.ceiling(other.id), other.ceiling)
})

test('requests are validated and only active connections are managed', t => {
  const f = fixture(t)
  const a = f.folder('a'), b = f.folder('b')
  const c = f.connection([a])
  const pending = f.connection([a], { activated:0 })
  const revoked = f.connection([a])
  f.read(h => h.prepare('UPDATE connections SET revoked=1 WHERE id=?').run(revoked.id))
  assert.equal(inspect(pending.key).status, 'inactive')
  assert.equal(inspect(revoked.key).status, 'inactive')
  assert.equal(inspect('AAAAAAAAAAAA').status, 'inactive')
  assert.equal(managePreferences('preview', { action:'preferences', key:c.key }, now).status, 'invalid')
  const input = trust(c.key, b)
  assert.equal(managePreferences('inspect', input, now).status, 'invalid')
  assert.equal(managePreferences('apply', input, now).status, 'invalid')
  assert.equal(managePreferences('preview', { ...input, revision:input.baseline }, now).status, 'invalid')
  assert.equal(preview({ ...input, extra:1 }).status, 'invalid')
  assert.equal(preview({ ...input, folder:'relative' }).status, 'invalid')
  assert.equal(preview({ ...input, agent:'Bad Agent' }).status, 'invalid')
  assert.equal(preview({ ...input, folder:null }).status, 'invalid')
  assert.equal(preview({ ...input, agent:'reader' }).status, 'changed')
  assert.equal(preview({ ...input, folder:join(f.root, 'missing') }).status, 'folder')
  assert.equal(preview({ ...input, folder:process.env.ILSON_HOME }).status, 'folder')
  // A drive root is a valid request. Whether it is allowed is decided by the folder checks.
  assert.notEqual(preview({ ...input, folder:'D:\\' }).status, 'invalid')
  assert.notEqual(preview({ ...input, folder:'C:/' }).status, 'invalid')
  assert.equal(preview({ ...input, baseline:'A'.repeat(43) }).status, 'changed')
})

test('edit moves the same agent and stopping trust ends it without reusing its ID', t => {
  const f = fixture(t)
  const a = f.folder('a'), b = f.folder('b'), d = f.folder('d')
  const c = f.connection([a], { write:true })
  const add = trust(c.key, b)
  assert.equal(apply(add, preview(add).revision).applied, true)
  const added = trust(c.key, d)
  assert.equal(apply(added, preview(added).revision).applied, true)
  assert.deepEqual(inspect(c.key).trusted.map((x: Data) => x.agent), ['trusted-1', 'trusted-2'])

  assert.equal(preview(trust(c.key, b, 'trusted-1')).status, 'unchanged')
  assert.equal(preview(trust(c.key, d, 'trusted-1')).status, 'duplicateFolder')
  assert.equal(preview(trust(c.key, a, 'trusted-9')).status, 'changed')
  const move = trust(c.key, a, 'trusted-1')
  const moved = preview(move)
  assert.equal(moved.status, 'ok')
  assert.equal(moved.agent, 'trusted-1')
  assert.equal(moved.previous, f.ceiling(c.id).folders.find(x => x.path.endsWith('b'))!.path)
  assert.equal(moved.addsFolder, false)
  assert.equal(moved.enablesWrite, false)
  assert.equal(moved.running, null)
  const ceilingBefore = f.ceiling(c.id)
  assert.equal(apply(move, moved.revision).applied, true)
  const trusted = inspect(c.key).trusted
  assert.deepEqual(trusted.map((x: Data) => x.agent), ['trusted-1', 'trusted-2'])
  assert.equal(trusted[0].folder, ceilingBefore.folders[0]!.path)
  assert.deepEqual(f.ceiling(c.id), ceilingBefore)

  const stop = trust(c.key, null, 'trusted-1')
  const ending = preview(stop)
  assert.equal(ending.status, 'ok')
  assert.equal(ending.folder, null)
  assert.equal(ending.previous, ceilingBefore.folders[0]!.path)
  assert.equal(ending.addsFolder, false)
  assert.equal(apply(stop, ending.revision).applied, true)
  assert.deepEqual(inspect(c.key).trusted.map((x: Data) => x.agent), ['trusted-2'])
  assert.deepEqual(f.ceiling(c.id), ceilingBefore)
  const rows = f.grants(c.id)
  assert.equal(rows.find(x => x.agent === 'trusted-1')!.ended, 1)
  assert.equal(rows.find(x => x.agent === 'trusted-2')!.ended, 0)
  assert.equal(preview(trust(c.key, null, 'trusted-1')).status, 'changed')

  const again = trust(c.key, b)
  const plan = preview(again)
  assert.equal(plan.agent, 'trusted-3')
  assert.equal(apply(again, plan.revision).applied, true)
  assert.deepEqual(inspect(c.key).trusted.map((x: Data) => x.agent), ['trusted-2', 'trusted-3'])
})

test('the guide preference overrides the global one per connection and never changes permissions', t => {
  const f = fixture(t)
  const a = f.folder('a')
  const c = f.connection([a])
  const other = f.connection([a])
  f.grant(c.id, 'reader', c.ceiling.folders[0]!)
  const grants = f.grants(c.id), ceiling = f.ceiling(c.id)
  const guide = (key: string, harness: string) => ({ action:'guide', key, baseline:inspect(key).baseline, harness })

  assert.equal(preview(guide(c.key, 'default')).status, 'unchanged')
  assert.equal(preview(guide(c.key, 'maybe')).status, 'invalid')
  const off = guide(c.key, 'off')
  const plan = preview(off)
  assert.deepEqual({ ...plan, revision:undefined }, { status:'ok', revision:undefined, harness:'off', effective:false })
  assert.equal(apply({ ...off, harness:'on' }, plan.revision).status, 'changed')
  assert.equal(apply(off, plan.revision).applied, true)
  assert.equal(apply(off, plan.revision).status, 'changed')
  let state = inspect(c.key)
  assert.equal(state.harness, 'off')
  assert.equal(state.effective, false)
  assert.equal(state.global, true)
  assert.equal(inspect(other.key).harness, 'default')
  f.read(db => {
    assert.equal(harnessEnabled(db, c.id), false)
    assert.equal(harnessEnabled(db, other.id), true)
    assert.equal(harnessEnabled(db), true)
    assert.equal(connectionGuide(db, c.id), '')
    assert.equal(initializeGuide(db, c.id), undefined)
    assert.notEqual(connectionGuide(db, other.id), '')
    assert.ok(initializeGuide(db, other.id))
    setHarness(db, false)
  })
  state = inspect(c.key)
  assert.equal(state.global, false)
  assert.equal(state.effective, false)
  const on = guide(c.key, 'on')
  assert.equal(preview(on).effective, true)
  assert.equal(apply(on, preview(on).revision).applied, true)
  f.read(db => {
    assert.equal(harnessEnabled(db, c.id), true)
    assert.equal(harnessEnabled(db, other.id), false)
    assert.notEqual(connectionGuide(db, c.id), '')
    assert.equal(connectionGuide(db, other.id), '')
  })
  const reset = guide(c.key, 'default')
  assert.equal(preview(reset).effective, false)
  assert.equal(apply(reset, preview(reset).revision).applied, true)
  assert.equal(inspect(c.key).harness, 'default')
  f.read(db => assert.equal(harnessEnabled(db, c.id), false))
  assert.deepEqual(f.grants(c.id), grants)
  assert.deepEqual(f.ceiling(c.id), ceiling)
})

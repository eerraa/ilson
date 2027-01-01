import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { cli } from '../../src/cli.ts'
import { manageConnection } from '../../src/connection-management.ts'
import { manageGrant } from '../../src/grant-management.ts'
import { ceilingFolder, grantRows, permission } from '../../src/grants.ts'
import { hash, openDatabase, type Ceiling } from '../../src/state.ts'
import { bridge } from '../../src/worker/catalog-program.ts'
import { taskMonitor, taskSnapshot } from '../../src/task-monitor.ts'
import { claim, markPrefix } from '../../src/marks.ts'
import { engine, long, read, until } from './fixture.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'grant-review-'))
  const home = join(root, 'home')
  const previous = process.env.ILSON_HOME
  process.env.ILSON_HOME = home
  const db = openDatabase()
  t.after(() => {
    db.close()
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:3 })
  })
  const project = join(root, 'project')
  const folder = join(project, 'sub')
  mkdirSync(folder, { recursive:true })
  const id = 'synthetic-connection'
  const key = hash(id).slice(0,12)
  const agent = 'worker'
  const ceiling: Ceiling = {
    folders:[ceilingFolder(db, project, resolve(import.meta.dirname, '../..'))],
    write:true, commands:'all', programs:[
      { name:'report', path:process.execPath, args:['private-argument'], env:{ KEY:'private-env' } },
      { name:'catalog-fake', path:process.execPath, args:['not-a-bridge'] },
      { name:'catalog-lost', path:process.execPath, args:[bridge, join(root, 'missing.json'), 'a'.repeat(64)] },
    ],
  }
  db.exec("INSERT INTO clients VALUES ('fixture','fixture','[]','none',NULL)")
  const create = db.prepare("INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES (?, 'fixture', ?, ?, ?, ?)")
  create.run(id, 'current', JSON.stringify(ceiling), 0, 1)
  create.run('old', 'current', JSON.stringify(ceiling), 1, 1)
  create.run('readonly', 'read', JSON.stringify({ ...ceiling, write:false, commands:'none' }), 0, 1)
  const add = { action:'add', key, agent, folder, write:false, commands:'none', hours:0.25, catalogs:[], programs:[] }
  const renew = { action:'renew', key, agent, hours:1 }
  const end = { action:'end', key, agent }
  let time = Date.now()
  const now = () => time
  function preview(input: object) {
    const reply = manageGrant('preview', input, now)
    assert.equal(reply.status, 'ok')
    if (!('step' in reply) || reply.step !== 'preview') throw Error('Missing revision')
    assert.doesNotMatch(JSON.stringify(reply), /synthetic-connection|private-argument|private-env|\.exe|missing\.json/)
    return reply
  }
  const apply = (input: object, revision = preview(input).revision) => manageGrant('apply', { ...input, revision }, now)
  const grant = () => grantRows(db,id,agent)[0]!
  const canUse = () => permission(db,id,agent,time,0)
  return { db, add, renew, end, grant, id, agent, key, project, folder, home, ceiling, preview, apply, canUse, now,
    advance: (ms: number) => { time += ms } }
}

test('preview is read-only, rechecks the selected folder, ceiling and exact reviewed operation', t => {
  const f = fixture(t)
  const { db, add, key, preview, apply, folder, home } = f
  const version = () => db.prepare('PRAGMA data_version').get()!.data_version
  const before = version()
  const plan = preview(add)
  assert.equal(plan.expires, f.now() + 900000)
  assert.equal(plan.write, false)
  assert.equal(existsSync(join(home,'config.json')), false)
  assert.equal(version(), before)
  assert.equal(manageGrant('apply', add).status, 'invalid')
  assert.equal(apply({ ...add, hours:12 }, plan.revision).status, 'stale')
  assert.equal(apply({ ...add, write:true }, plan.revision).status, 'stale')
  assert.equal(apply({ ...add, key:hash('old').slice(0,12) }, plan.revision).status, 'inactive')
  assert.equal(apply({ ...add, key:hash('readonly').slice(0,12), write:true }, plan.revision).status, 'ceiling')
  assert.equal(apply({ ...add, folder:home }, plan.revision).status, 'folder')
  assert.equal(apply({ ...add, folder:join(f.project,'..') }, plan.revision).status, 'folder')
  assert.equal(apply({ ...add, folder:join(f.project,'absent') }, plan.revision).status, 'folder')
  renameSync(folder, folder + '-previous')
  mkdirSync(folder)
  assert.equal(apply(add, plan.revision).status, 'stale')
  assert.equal(f.grant(), undefined)
  assert.equal(version(), before)
  const next = preview({ ...add, key, hours:8760 })
  assert.equal(apply({ ...add, hours:8760 }, next.revision).status, 'ok')
  assert.equal(f.canUse()?.commands, 'none')
  assert.equal(manageGrant('preview',add).status,'duplicate')
})

test('expiry can be renewed with identical rights, retirement permanently rejects new calls and reuse', t => {
  const f = fixture(t)
  const add = { ...f.add, commands:'named', programs:['report'] }
  assert.equal(f.apply(add).status,'ok')
  const original = f.grant()
  const inspect = { ...f.end, action:'inspect' }
  const version = () => f.db.prepare('PRAGMA data_version').get()!.data_version
  const before = version()
  const view = manageGrant('inspect', inspect, f.now)
  assert.ok('renewable' in view && view.renewable && !view.wasExpired && !('revision' in view))
  assert.equal(manageGrant('apply',inspect).status,'invalid')
  assert.equal(manageGrant('inspect',f.end).status,'invalid')
  assert.equal(version(),before)
  const stale = f.preview(f.end)
  f.advance(900001)
  assert.equal(f.canUse(),undefined)
  assert.equal(f.grant().reason,'expired')
  assert.equal(f.apply(f.end,stale.revision).status,'stale')
  assert.equal(f.preview(f.renew).wasExpired,true)
  assert.equal(manageGrant('preview',{ ...f.renew, write:true }).status,'invalid')
  assert.equal(f.apply(f.renew).status,'ok')
  assert.deepEqual({ ...f.grant() },{ ...original, expires:f.now()+3600000 })
  assert.deepEqual(f.canUse()?.programs.map(p => p.name), ['report'])
  assert.equal(f.apply(f.end).status,'ok')
  assert.equal(f.canUse(),undefined)
  assert.equal(f.grant().reason,'ended by owner')
  assert.equal(manageGrant('preview',f.renew).status,'blocked')
  assert.equal(manageGrant('preview',f.end).status,'ended')
  assert.equal(manageGrant('preview',add).status,'duplicate')
})

test('selection and duration checks include stale definitions and unavailable catalog bindings', t => {
  const f = fixture(t)
  const named = { ...f.add, commands:'named', programs:['report'] }
  for (const item of [
    { ...named, programs:[] }, { ...named, programs:['report','report'] },
    { ...named, programs:['catalog-lost'] }, { ...named, programs:[], catalogs:['fake'] },
    { ...named, hours:73 }, { ...f.add, write:true, hours:73 }, { ...f.add, commands:'all' },
    { ...named, key:hash('readonly').slice(0,12) }, { ...f.add, commands:'all', write:true, programs:['report'] },
  ]) assert.notEqual(manageGrant('preview',item).status,'ok')
  assert.equal(manageGrant('preview',{ ...named, programs:[], catalogs:['lost'] }).status,'catalog')
  const plan = f.preview(named)
  f.ceiling.programs[0]!.args = ['other-argument']
  f.db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify(f.ceiling),f.id)
  assert.equal(f.apply(named,plan.revision).status,'stale')
  assert.equal(f.grant(),undefined)
  assert.equal(f.apply({ ...f.add, commands:'all', write:true, hours:72 }).status,'ok')
  assert.equal(f.canUse()?.commands,'all')
})

test('CLI and manager agree on expiry and withdrawal even if the project disappears', async t => {
  const f = fixture(t)
  const run = (...args:string[]) => cli(['grant',...args], f.now)
  assert.match(await run('add','current',f.agent,'--folder',f.folder,'--hours','1'),/^Granted /)
  f.advance(3600001)
  assert.equal(f.preview(f.renew).wasExpired,true)
  await run('renew',f.id,f.agent,'--hours','0.25')
  assert.equal(f.grant().expires,f.now()+900000)
  renameSync(f.folder,f.folder+'-old')
  assert.equal(manageGrant('preview',f.renew).status,'blocked')
  assert.equal(f.apply(f.end).status,'ok')
  await assert.rejects(run('renew',f.id,f.agent),/owner/)
  await assert.rejects(run('end',f.id,f.agent),/No open grant/)
})

test('an expired grant says whether its period can be reset, which has to come before an edit', t => {
  const f = fixture(t), edit = { ...f.add, action:'edit' }
  const shown = () => {
    const { grants:[grant] } = manageConnection('inspect',{ action:'details', key:f.key },f.now) as { grants:Record<string, unknown>[] }
    return [grant!.status, grant!.renewable]
  }
  f.apply(f.add)
  assert.deepEqual(shown(),['issued',undefined])
  f.advance(900001)
  assert.deepEqual(shown(),['expired',true])
  assert.equal(manageGrant('preview',edit,f.now).status,'expired')
  renameSync(f.folder,f.folder+'-old')
  assert.deepEqual(shown(),['expired',false])
  renameSync(f.folder+'-old',f.folder)
  assert.equal(f.apply(f.renew).status,'ok')
  assert.equal(f.apply(edit).status,'ok')
})

test('a renewable expired grant can be retired directly without restoring access', t => {
  const f = fixture(t)
  f.apply(f.add)
  f.advance(900001)
  assert.equal(f.canUse(),undefined)
  assert.equal(f.preview(f.end).wasExpired,true)
  assert.equal(f.apply(f.end).status,'ok')
  assert.equal(f.canUse(),undefined)
  assert.equal(manageGrant('preview', f.renew).status,'blocked')
})

test('replacement ends the old id and issues a new one atomically, never reusing an id', t => {
  const f = fixture(t)
  const { db, key } = f
  assert.equal(f.apply(f.add).status, 'ok')
  assert.equal(f.apply({ ...f.add, agent:'keep' }).status, 'ok')
  const rows = () => JSON.stringify(db.prepare("SELECT * FROM grants WHERE agent<>'worker' AND agent<>'worker-2' ORDER BY rowid").all())
  const untouched = rows()
  const version = () => db.prepare('PRAGMA data_version').get()!.data_version
  const replace = { ...f.add, action:'replace', next:'worker-2', write:true, hours:2 }
  assert.equal(manageGrant('preview', { ...replace, next:'worker' }).status, 'duplicate')
  assert.equal(manageGrant('preview', { ...replace, next:'keep' }).status, 'duplicate')
  assert.equal(manageGrant('preview', { ...replace, agent:'absent' }).status, 'ended')
  const before = version()
  const plan = manageGrant('preview', replace, f.now) as Record<string, any>
  assert.equal(plan.status, 'ok')
  assert.equal(version(), before)
  assert.deepEqual([plan.previous.agent, plan.previous.write, plan.previous.folder, plan.previous.running],
    ['worker', false, f.folder, null])
  assert.deepEqual([plan.next.agent, plan.next.write, plan.next.folder], ['worker-2', true, f.folder])
  assert.equal(plan.expires, f.now() + 7200000)
  assert.equal(plan.live, false)
  assert.doesNotMatch(JSON.stringify(plan), /synthetic-connection|private-argument|private-env/)
  assert.equal(manageGrant('apply', { ...replace, hours:3, revision:plan.revision }, f.now).status, 'stale')
  assert.equal(manageGrant('apply', { ...replace, next:'worker-3', revision:plan.revision }, f.now).status, 'stale')
  assert.equal(f.canUse()?.write, false)
  assert.equal(manageGrant('apply', { ...replace, revision:plan.revision }, f.now).status, 'ok')
  assert.equal(f.canUse(), undefined)
  assert.equal(f.grant().reason, 'ended by owner')
  const next = permission(db, f.id, 'worker-2', f.now(), 0)
  assert.deepEqual([next?.root, next?.write, next?.commands], [f.folder, true, 'none'])
  assert.equal(rows(), untouched)
  assert.equal(manageGrant('apply', { ...replace, revision:plan.revision }, f.now).status, 'ended')
  assert.equal(manageGrant('preview', { ...replace, agent:'worker-2', next:'worker' }).status, 'duplicate')
  assert.equal(manageGrant('preview', { ...f.add, agent:'worker' }).status, 'duplicate')
  assert.equal(hash(f.id).slice(0,12), key)
})

test('a replacement raced by a narrower ceiling or a failed insert keeps the reviewed grant unchanged', t => {
  const f = fixture(t)
  const { db } = f
  assert.equal(f.apply(f.add).status, 'ok')
  const replace = { ...f.add, action:'replace', next:'worker-2', write:true }
  const state = () => JSON.stringify([db.prepare('SELECT * FROM grants ORDER BY rowid').all(),
    db.prepare('SELECT * FROM flags ORDER BY rowid').all()])
  const original = state()
  const raced = manageGrant('preview', replace, f.now) as Record<string, any>
  db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify({ ...f.ceiling, write:false, commands:'none' }), f.id)
  assert.notEqual(manageGrant('apply', { ...replace, revision:raced.revision }, f.now).status, 'ok')
  assert.equal(state(), original)
  assert.equal(f.canUse()?.write, false)
  db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify(f.ceiling), f.id)
  const named = { ...replace, commands:'named', programs:['report'] }
  const plan = manageGrant('preview', named, f.now) as Record<string, any>
  assert.equal(plan.status, 'ok')
  // The end of the old grant runs first. A failure at the insert must roll the end back as well.
  db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON grants WHEN NEW.agent='worker-2'
    BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`)
  assert.equal(manageGrant('apply', { ...named, revision:plan.revision }, f.now).status, 'invalid')
  assert.equal(state(), original)
  assert.equal(f.canUse()?.write, false)
  db.exec('DROP TRIGGER fail_insert')
  assert.equal(manageGrant('apply', { ...named, revision:plan.revision }, f.now).status, 'ok')
  assert.equal(f.canUse(), undefined)
  assert.deepEqual(permission(db, f.id, 'worker-2', f.now(), 0)?.programs.map(p => p.name), ['report'])
})

test('an uninitialized home is reported as such and never created by the management scripts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grant-empty-'))
  const previous = process.env.ILSON_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:3 })
  })
  const { manageConnection } = await import('../../src/connection-management.ts')
  const { manage } = await import('../../src/catalog-management.ts')
  const key = 'abcdef123456'
  const check = async () => [
    manageGrant('inspect', { action:'inspect', key, agent:'reader' }).status,
    manageGrant('preview', { action:'end', key, agent:'reader' }).status,
    manageConnection('inspect', { action:'inspect' }).status,
    manageConnection('inspect', { action:'details', key }).status,
    (await manage('preview', { action:'remove', label:'notes', key })).status,
  ]
  for (const home of [join(root, 'absent'), join(root, 'empty')]) {
    process.env.ILSON_HOME = home
    const file = join(home, 'state.db')
    // A zero-byte file is an empty database too.
    if (home.endsWith('empty')) {
      mkdirSync(home)
      writeFileSync(file, '')
    }
    assert.deepEqual(await check(), Array(5).fill('uninitialized'))
    assert.equal(existsSync(file), home.endsWith('empty'))
    assert.ok(!existsSync(home) || readdirSync(home).length === 1)
  }
  // Malformed requests are still refused before the home is looked at.
  assert.equal(manageGrant('inspect', { action:'inspect', key:'short', agent:'reader' }).status, 'invalid')
})

test('retirement and replacement bind the reviewed running tasks of that agent and the router run', async t => {
  const f = fixture(t)
  const { db } = f
  assert.equal(f.apply(f.add).status, 'ok')
  assert.equal(f.apply({ ...f.add, agent:'other' }).status, 'ok')
  let boot = 'synthetic-a'
  let mark = await claim(markPrefix(f.home), boot)
  t.after(() => mark.close())
  db.prepare('INSERT INTO router (id,boot,pid,started,heartbeat,completed,workers,ended) VALUES(1,?,?,?,?,0,1,0)')
    .run(boot, process.pid, f.now(), f.now())
  let monitor = taskMonitor(db, boot, Date.now)
  const owner = (agent: string) => ({ incarnation:'synthetic', grant:{ connection:f.id, agent } })
  const worker = owner('worker'), other = owner('other')
  monitor.sync()
  const end = f.end
  const replace = { ...f.add, action:'replace', next:'worker-2' }
  const review = (input: object) => f.preview(input) as Record<string, any>
  const apply = (input: object, plan: Record<string, any>, tasks: unknown = plan.tasks) =>
    manageGrant('apply', { ...input, revision:plan.revision, tasks }, f.now).status
  const active = () => assert.ok(f.canUse(), 'the reviewed grant must stay')

  // The review must be refused if it carries the apply-only field.
  assert.equal(manageGrant('preview', { ...end, tasks:[] }, f.now).status, 'invalid')
  // A task that starts after a review showing none blocks both actions, for an agent that has run before or not.
  for (const input of [end, replace]) {
    const plan = review(input)
    assert.deepEqual([plan.tasks, plan.running ?? plan.previous.running], [[], 0])
    monitor.start(worker, 'pc_exec', 'job-' + input.action, () => {})
    monitor.sync()
    assert.equal(apply(input, plan), 'stale')
    active()
    monitor.finish(worker, 'pc_exec', 'job-' + input.action, 'ok')
    monitor.sync()
  }
  // The same number of tasks, but a different one, is a new review.
  monitor.start(worker, 'pc_exec', 'first', () => {})
  monitor.sync()
  const one = review(replace)
  assert.equal(one.previous.running, 1)
  monitor.finish(worker, 'pc_exec', 'first', 'ok')
  monitor.start(worker, 'pc_exec', 'second', () => {})
  monitor.sync()
  assert.equal(apply(replace, one), 'stale')
  active()
  // A client that does not return the reviewed tasks cannot apply while tasks can be checked.
  const fresh = review(end)
  assert.equal(fresh.running, 1)
  assert.equal(manageGrant('apply', { ...end, revision:fresh.revision }, f.now).status, 'stale')
  assert.equal(apply(end, fresh, null), 'stale')
  active()
  // A router restart is a different server state, even when the task list reads the same.
  mark.close()
  boot = 'synthetic-b'
  mark = await claim(markPrefix(f.home), boot)
  db.prepare('UPDATE router SET boot=?').run(boot)
  monitor = taskMonitor(db, boot, Date.now)
  monitor.sync()
  assert.equal(apply(end, fresh), 'stale')
  active()
  // Whether tasks can be checked at all is part of the review: off after a live review, and live after an off one.
  const live = review(end)
  db.prepare('UPDATE router SET heartbeat=0').run()
  assert.equal(apply(end, live), 'stale')
  const off = review(end)
  assert.deepEqual([off.tasks, off.running, off.live], [null, null, false])
  db.prepare('UPDATE router SET heartbeat=?').run(f.now())
  assert.equal(apply(end, off), 'stale')
  active()
  // Urgent retirement: a reviewed task that ended, another agent's new task and blocked requests never block it.
  monitor.start(worker, 'pc_exec', 'urgent', () => {})
  monitor.sync()
  const urgent = review(end)
  assert.equal(urgent.running, 1)
  monitor.finish(worker, 'pc_exec', 'urgent', 'cancelled')
  monitor.start(other, 'pc_exec', 'unrelated', () => {})
  monitor.sync()
  db.exec("INSERT OR IGNORE INTO flags VALUES ('stop')")
  assert.equal(apply(end, urgent), 'ok')
  assert.equal(f.grant().reason, 'ended by owner')
  // Blocked requests refuse every call, so check the other grant's row rather than its permission.
  assert.equal(grantRows(db, f.id, 'other')[0]!.ended, 0)
  db.exec("DELETE FROM flags WHERE name='stop'")
  assert.ok(permission(db, f.id, 'other', f.now(), 0))
})

test('a replacement applies when the reviewed task is still the only one, in one transaction', async t => {
  const f = fixture(t)
  const { db } = f
  assert.equal(f.apply(f.add).status, 'ok')
  const boot = 'synthetic-c'
  const mark = await claim(markPrefix(f.home), boot)
  t.after(() => mark.close())
  db.prepare('INSERT INTO router (id,boot,pid,started,heartbeat,completed,workers,ended) VALUES(1,?,?,?,?,0,1,0)')
    .run(boot, process.pid, f.now(), f.now())
  const monitor = taskMonitor(db, boot, Date.now)
  monitor.start({ incarnation:'synthetic', grant:{ connection:f.id, agent:'worker' } }, 'pc_code', 'kept', () => {})
  monitor.sync()
  const replace = { ...f.add, action:'replace', next:'worker-2', write:true }
  const plan = f.preview(replace) as Record<string, any>
  assert.equal(plan.previous.running, 1)
  assert.equal(plan.tasks.length, 1)
  assert.equal(manageGrant('apply', { ...replace, revision:plan.revision, tasks:plan.tasks }, f.now).status, 'ok')
  assert.equal(f.canUse(), undefined)
  assert.equal(permission(db, f.id, 'worker-2', f.now(), 0)?.write, true)
})

for (const warm of [false, true]) for (const action of ['end', 'replace'] as const) {
  test(`a loopback task that starts after the review blocks ${action} (worker used before: ${warm})`, async t => {
    const f = await engine(t, {}, {}, false, Date.now)
    const c = await f.connect()
    const worker = await c.add('writer')
    if (warm) await worker.ok('pc_read', read)
    const key = hash(c.connection).slice(0, 12)
    const input = { action, key, agent:'writer', ...(action === 'replace' ?
      { next:'reader', write:false, commands:'none', folder:f.project, programs:[], catalogs:[], hours:1 } : {}) }
    const preview = () => manageGrant('preview', input) as Record<string, any>
    const before = preview()
    assert.deepEqual(before.tasks, [])
    await worker.ok('pc_exec', long('after-review'))
    await until(() => taskSnapshot().tasks.some(x => x.agent === 'writer' && x.result === 'running'), 8000)
    assert.equal(manageGrant('apply', { ...input, revision:before.revision, tasks:before.tasks }).status, 'stale')
    assert.ok(worker.worker(), 'the worker process keeps running')
    const again = preview()
    assert.equal(again.tasks.length, 1)
    assert.equal(manageGrant('apply', { ...input, revision:again.revision, tasks:again.tasks }).status, 'ok')
    await until(() => !worker.worker(), 8000)
  })
}

test('a loopback worker observes manager issue, renewal, and permanent retirement', async t => {
  let time = Date.now()
  const now = () => time
  const f = await engine(t, {}, {}, false, now)
  const c = await f.connect([])
  const key = hash(c.connection).slice(0, 12)
  const agent = 'synthetic-reader'
  const reader = c.client(agent)
  const apply = (change: object) => {
    const request = { key, agent, ...change }
    const result = manageGrant('preview', request, now)
    assert.ok('step' in result && result.step === 'preview')
    assert.equal(manageGrant('apply', { ...request, revision:result.revision, ...('tasks' in result ? { tasks:result.tasks } : {}) }, now).status,'ok')
  }
  await reader.error('pc_read', read, 'denied')
  apply({ action:'add', folder:f.project, write:false, commands:'none', hours:0.25, programs:[], catalogs:[] })
  assert.equal((await reader.ok('pc_read', read)).text,'original')
  time += 900001
  await reader.error('pc_read', read, 'denied')
  await until(() => !reader.worker())
  apply({ action:'renew', hours:1 })
  assert.equal((await reader.ok('pc_read', read)).text,'original')
  apply({ action:'end' })
  await reader.error('pc_read', read, 'denied')
  await until(() => !reader.worker())
})

test('retiring a running worker stops only that worker within five seconds', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const keep = await c.add('keep', [])
  const writer = await c.add('writer')
  await keep.ok('pc_read', read)
  await writer.ok('pc_exec', long('retire-running'))
  await until(() => taskSnapshot().tasks.some(task => task.agent === 'writer' && task.result === 'running'))
  const request = { action:'end', key:hash(c.connection).slice(0,12), agent:'writer' }
  const plan = manageGrant('preview', request)
  assert.equal(plan.running, 1)
  assert.equal(manageGrant('apply', { ...request, revision:plan.revision, tasks:plan.tasks }).status, 'ok')
  await until(() => !writer.worker(), 5000)
  await writer.error('pc_read', read, 'denied')
  assert.equal((await keep.ok('pc_read', read)).text, 'original')
})

test('a loopback worker loses the old id and gains the new one only after an atomic replacement', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect(['--write'])
  const key = hash(c.connection).slice(0, 12)
  const keep = await c.add('keep', [])
  const reader = c.client('reader')
  const writer = c.client('reader-2')
  const change = (input: object) => {
    const request = { key, agent:'reader', programs:[], catalogs:[], hours:1, folder:f.project, ...input }
    const result = manageGrant('preview', request) as Record<string, any>
    assert.equal(result.status, 'ok')
    return manageGrant('apply', { ...request, revision:result.revision, ...('tasks' in result ? { tasks:result.tasks } : {}) }).status
  }
  assert.equal(change({ action:'add', write:false, commands:'none' }), 'ok')
  assert.equal((await reader.ok('pc_read', read)).text, 'original')
  const save = { op:'save', mode:'create', path:'new.txt', content:'data' }
  await reader.error('pc_write', save, 'denied')
  await writer.error('pc_read', read, 'denied')
  assert.equal(change({ action:'replace', next:'reader-2', write:true, commands:'none' }), 'ok')
  await reader.error('pc_read', read, 'denied')
  await until(() => !reader.worker())
  await writer.ok('pc_write', save)
  assert.equal((await keep.ok('pc_read', read)).text, 'original')
})

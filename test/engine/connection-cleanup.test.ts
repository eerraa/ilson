import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { drainCleanup, queueCleanup, recordCollector } from '../../src/connection-cleanup.ts'
import { manageConnection } from '../../src/connection-management.ts'
import { hash, openDatabase, transaction } from '../../src/state.ts'
import { taskSnapshot } from '../../src/task-monitor.ts'
import { engine, long, read, until } from './fixture.ts'

test('offline cleanup is transaction-bound and cannot traverse redirected agent records',async t=>{
  const old=process.env.ILSON_HOME
  const root=mkdtempSync(join(tmpdir(),'ilson-delete-'))
  const home=process.env.ILSON_HOME=join(root,'home')
  const db=openDatabase()
  t.after(()=>{
    db.close()
    if (old===undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME=old
    rmSync(root,{recursive:true,force:true})
  })
  const id=randomUUID(), other=randomUUID(), unsafe=randomUUID()
  const records=join(home,'agents',id)
  const project=join(root,'workspace')
  mkdirSync(project)
  writeFileSync(join(project,'keep'),'user data')
  mkdirSync(records,{recursive:true})
  mkdirSync(join(home,'agents',other))
  writeFileSync(join(records,'log.jsonl'),'private')
  symlinkSync(project,join(records,'link'),'junction')
  symlinkSync(project,join(home,'agents',unsafe),'junction')
  assert.throws(()=>queueCleanup(db,id))
  assert.throws(()=>transaction(db,()=>queueCleanup(db,'../workspace')))
  assert.throws(()=>transaction(db,()=>{queueCleanup(db,id);throw new Error('rollback')}))
  assert.equal(drainCleanup(id),true)
  assert.ok(existsSync(records))
  transaction(db,()=>{queueCleanup(db,id);queueCleanup(db,unsafe)})
  assert.equal(drainCleanup(unsafe),false)
  assert.equal(drainCleanup(id),true)
  assert.ok(!existsSync(records))
  assert.ok(existsSync(join(home,'agents',other)))
  const collector=recordCollector(db,home,()=>true)
  collector.collect()
  await collector.idle()
  assert.equal(readFileSync(join(project,'keep'),'utf8'),'user data')
  assert.deepEqual(db.prepare('SELECT id FROM connection_cleanup').all().map(x=>x.id),[unsafe])
})

test('deleting a live connection drains only its workers, logs and buffered tasks',async t=>{
  const f=await engine(t,{},{},false,Date.now)
  const c=await f.connect(), keep=await f.connect()
  const a=await c.add('tester'), other=await keep.add('tester')
  const key=hash(c.connection).slice(0,12)
  const folder=join(f.home,'agents',c.connection)
  await other.ok('pc_read',read)
  await a.ok('pc_exec',long('delete-run'))
  await until(()=>taskSnapshot().tasks.some(r=>r.connection===key && r.key))
  const request={action:'delete',key}
  const plan=manageConnection('preview',request) as any
  assert.equal(plan.status,'ok')
  assert.equal(plan.tasks.length,1)
  assert.ok(existsSync(folder))
  const result=manageConnection('apply',{...request,revision:plan.revision}) as any
  assert.equal(result.applied,true)
  assert.equal(result.cleanupPending,true)
  await until(()=>!a.worker() && !existsSync(folder),12000)
  assert.ok(!taskSnapshot().tasks.some(r=>r.connection===key))
  assert.ok(existsSync(other.state))
  assert.equal((await other.ok('pc_read',read)).text,'original')
  assert.equal(readFileSync(join(f.project,read.path),'utf8'),'original')
})

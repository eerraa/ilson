import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { trackInputs } from '../../src/worker/inputs.ts'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call, hash } from '../../src/worker/protocol.ts'
import { fixture, limits, node } from './fixture.ts'

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (condition()) return
    await delay(25)
  }
  assert.fail('Condition was not reached')
}

test('edit preflight checks final UTF-8 bytes, not characters, including unchanged text', async t => {
  const f = fixture(t), w = await f.start()
  const path = 'text.txt', file = join(f.root, path)
  // 65536 * 32 UTF-8 two-byte characters = exactly 4 MiB.
  const text = 'x'.repeat(65536), edits = [{ old: 'x', new: 'é'.repeat(32) }]
  const args = { path, op:'check-byte-limit', check:true, all:true, edits }
  writeFileSync(file, text)
  assert.equal((await w.ok('pc_edit', { ...args, base:hash(text) })).replacements, 65536)
  const larger = text + '!'
  writeFileSync(file, larger)
  const request = { ...args, base:hash(larger) }
  assert.match((await w.error('pc_edit', request, 'too_large')).message, /exceeds 4 MiB/)
  assert.match((await w.error('pc_edit', { ...request, check:false }, 'too_large')).message, /exceeds 4 MiB/)
  assert.equal(readFileSync(file, 'utf8'), larger)
  assert.ok(!w.messages.some(m => m.for === 'publish'))
  assert.deepEqual((await w.ok('pc_job', { edits:true })).edits, [])
})

test('edit preflight admits 100000 matches but rejects a 100001st target without reserving its op', async t => {
  const f = fixture(t), w = await f.start()
  const path = 'many.txt', file = join(f.root, path)
  const text = 'a'.repeat(100000), args = { path, op:'target-cap', check:true, all:true, edits:[{old:'a', new:'b'}] }
  writeFileSync(file, text)
  assert.equal((await w.ok('pc_edit',{ ...args, base:hash(text) })).replacements, 100000)
  const tooMany = text + 'a'
  writeFileSync(file, tooMany)
  const oversized = { ...args, base:hash(tooMany) }
  assert.match((await w.error('pc_edit', oversized, 'too_large')).message, /100000 replacements/)
  assert.match((await w.error('pc_edit', { ...oversized, check:false }, 'too_large')).message, /100000 replacements/)
  assert.equal(readFileSync(file, 'utf8'), tooMany)
  assert.deepEqual((await w.ok('pc_job', { edits:true })).edits, [])
  // A rejected preflight/attempt does not consume the op.
  const valid = await w.ok('pc_edit', { path, op:args.op, base:hash(tooMany), edits:[{ old:tooMany, new:'done' }] })
  assert.equal(valid.version, hash('done'))
})

test('tracking a file changed between reading bytes and checking its stamp refuses the sample', t => {
  const f=fixture(t), config=f.configuration({commands:'all'}), journal=new Journal(config)
  const file=join(f.root,'tracked.txt')
  writeFileSync(file,'before')
  const readOriginal=fs.readFileSync, later='longer after read'
  let intercepted=false
  // A deterministic interleaving at the descriptor read. The bytes are the real old bytes;
  // the second real stat must not let the resulting impossible snapshot certify a job.
  const mock=t.mock.method(fs,'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const data=Reflect.apply(readOriginal,fs,args)
    if (typeof args[0]==='number' && !intercepted) {
      intercepted=true
      writeFileSync(file,later)
    }
    return data
  })
  syncBuiltinESMExports()
  try {
    assert.throws(()=>trackInputs(config,['tracked.txt'],new Call(1,Date.now()+10000),journal),{code:'changed'})
    assert.equal(intercepted,true)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    journal.db.close()
  }
  assert.equal(readFileSync(file,'utf8'),later)
})

test('a known tracked change outranks a missing input while keeping the exit and both file states', async t => {
  const f=fixture(t), w=await f.start({commands:'all'})
  writeFileSync(join(f.root,'changed.txt'),'before')
  writeFileSync(join(f.root,'gone.txt'),'gone')
  const args={ ...node('mixed-inputs', "const fs=require('node:fs');fs.writeFileSync('changed.txt','after');fs.unlinkSync('gone.txt');process.exitCode=7"),
    track:['gone.txt','changed.txt'], waitSeconds:10 }
  const result=await w.ok('pc_exec',args)
  const expected={state:'changed',files:[{path:'gone.txt',version:hash('gone'),state:'unknown',note:'Does not exist'},
    {path:'changed.txt',version:hash('before'),state:'changed'}]}
  assert.deepEqual([result.status,result.code,result.inputs],['exited',7,expected])
  writeFileSync(join(f.root,'gone.txt'),'gone')
  assert.deepEqual((await w.ok('pc_job',{op:args.op})).inputs,expected)
  assert.deepEqual((await w.ok('pc_exec',args)).inputs,expected)
})

test('stale checks retain the newest build and test of identical inputs as separate evidence', async t => {
  const f=fixture(t), w=await f.start({commands:'all'})
  const path='source.txt', file=join(f.root,path)
  writeFileSync(file,'old')
  const testOp=(op:string)=>w.ok('pc_exec',{...node(op,'void 0'),track:[path]})
  const buildOp=(op:string)=>w.ok('pc_exec',{...node(op,"require('node:fs').copyFileSync('source.txt','artifact.txt')"),
    track:[path],produces:['artifact.txt']})
  for (const op of ['build-old','build-new']) assert.equal((await buildOp(op)).code,0)
  for (const op of ['check-old','check-new']) assert.equal((await testOp(op)).code,0)
  const edit=await w.ok('pc_write',{path,mode:'replace',base:hash('old'),op:'edit',content:'new'})
  assert.deepEqual(edit.staleJobs,['check-new','build-new'])
})

test('a similarly prefixed sibling edit does not report an already stale tracked folder', async t => {
  const f=fixture(t), w=await f.start({commands:'all'})
  for(const folder of ['app','app-backup']) {
    mkdirSync(join(f.root,folder))
    writeFileSync(join(f.root,folder,'file.txt'),'old')
  }
  await w.ok('pc_exec',{...node('check-app','void 0'),track:['app']})
  writeFileSync(join(f.root,'app','file.txt'),'changed outside Ilson')
  assert.equal((await w.ok('pc_job',{op:'check-app'})).inputs.state,'changed')
  const unrelated=await w.ok('pc_write',{path:'app-backup/file.txt',mode:'replace',base:hash('old'),op:'sibling',content:'new'})
  assert.equal(unrelated.staleJobs,undefined)
})

test('a completed command can be queried with cancel without a new effect permit', async t => {
  const f=fixture(t), w=await f.start({commands:'all'})
  const result=await w.ok('pc_exec',node('finished','console.log("not success");process.exitCode=7'))
  assert.equal(result.code,7)
  const before=w.messages.filter(m=>m.for==='cancel').length
  w.controls.permit=m=>m.for!=='cancel'
  const again=await w.ok('pc_job',{job:result.job,cancel:true,waitSeconds:1})
  assert.deepEqual(again,{...result,cancellation:'ended'})
  assert.equal(w.messages.filter(m=>m.for==='cancel').length,before)
})

test('the output quota never evicts a job log waiting on its start permit', async t => {
  const f=fixture(t), w=await f.start({commands:'all',limits:{...limits,commands:3,jobOutputs:1}})
  const held:Record<string,any>[]=[], released=new Set<Record<string,any>>()
  const pending:ReturnType<typeof w.ok>[]=[]
  w.controls.permit=m=>{
    if(m.for==='start' && held.length<2){held.push(m);return undefined}
    return true
  }
  const start=(op:string,text:string)=>{
    const command=w.ok('pc_exec',node(op,'console.log('+JSON.stringify(text)+')'))
    pending.push(command)
    // Pending commands are settled in finally even if an earlier assertion fails.
    void command.catch(()=>{})
    return command
  }
  const release=(permit:Record<string,any>,ok:boolean)=>{
    released.add(permit)
    w.send({...permit,ok})
  }
  try {
    const a=start('held-a','first')
    await until(()=>held.length===1)
    const first=await w.ok('pc_job',{op:'held-a'})
    const b=start('held-b','second')
    await until(()=>held.length===2)
    const second=await w.ok('pc_job',{op:'held-b'})
    const logs=[first.job,second.job].map(id=>join(f.stateDir,id+'.out'))
    assert.ok(logs.every(existsSync))
    const finished=await w.ok('pc_exec',node('third','console.log("third")'))
    assert.equal(finished.code,0)
    assert.ok(logs.every(existsSync),'pending logs were evicted while no command had started')
    // Once each has finished, the normal oldest-first quota may remove its log.
    // Both original commands must still have their authoritative exit results.
    release(held[0]!,true)
    const endedA=await a
    assert.deepEqual([endedA.status,endedA.code],['exited',0])
    assert.ok(existsSync(logs[1]!))
    release(held[1]!,true)
    const endedB=await b
    assert.deepEqual([endedB.status,endedB.code],['exited',0])
  } finally {
    for(const permit of held) if(!released.has(permit)) release(permit,false)
    await Promise.allSettled(pending)
  }
})

test('review pages at eight records and new reservations do not shift their exclusive cursor', t => {
  const f=fixture(t), config=f.configuration({commands:'all'}), journal=new Journal(config)
  try{
    const jobs=new Jobs(config,journal)
    const reserve=(i:number)=>{
      const op='check-'+i
      journal.reserve(op,'fingerprint','job-'+i)
      journal.finish(op,{job:'job-'+i,status:'exited',code:7},[])
    }
    for(let i=1;i<=10;i++)reserve(i)
    const review=(cursor?:number)=>jobs.review(cursor,new Call(1,Date.now()+5000))
    const first=review()
    assert.deepEqual(first.review.map(r=>r.op),Array.from({length:8},(_,i)=>'check-'+(10-i)))
    assert.equal(first.nextCursor,3)
    reserve(11)
    const next=review(first.nextCursor!)
    assert.deepEqual(next.review.map(r=>r.op),['check-2','check-1'])
    assert.equal(next.nextCursor,null)
    assert.ok(first.review.concat(next.review).every(r=>r.status==='exited'&&r.code===7))
  }finally{journal.db.close()}
})

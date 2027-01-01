import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join, parse } from 'node:path'
import test, {type TestContext} from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { workingGuide } from '../../src/core/connection-guide.ts'
import { observeGuidance } from '../../src/core/guidance-store.ts'
import { readPolicy, savePolicy } from '../../src/core/policy-store.ts'
import { inventory } from '../../src/inventory.ts'
import { waitingForOwner } from '../../src/policy-management.ts'
import { hash, openDatabase, transaction } from '../../src/state.ts'
import { guidanceBytes } from '../../src/worker/guidance.ts'
import { engine, read, until } from './fixture.ts'
import { callback, registration, setup as setupFront, verifier } from '../fixture.ts'
import { mcpCall } from '../mcp-call.ts'

for (const [preset,sandbox,approval] of [
  ['full','danger-full-access','never'],['auto','workspace-write','on-request'],['read','read-only','on-request']
]) test('pairing activates only the reviewed '+preset+' policy after login',async t=>{
  const f=await setupFront(t,false,undefined,{shells:{powershell:null,bash:null}},false,Date.now)
  const folder=join(f.root,'demo')
  mkdirSync(folder)
  writeFileSync(join(folder,read.path),'active')
  const action=(step:string,body:object)=>manageConnection(step,body) as Record<string,any>
  const open={action:'open'}
  assert.equal(action('apply',{...open,revision:action('preview',open).revision}).status,'ok')
  const reply=await f.post('/register',JSON.stringify({...registration,token_endpoint_auth_method:'none'}),
    {'Content-Type':'application/json'})
  const {client_id}=await reply.json() as {client_id:string}
  const attempt=await f.attempt(client_id)
  const request={action:'approve',label:'trial',folders:[folder],commands:'none',write:false,key:attempt.request,preset}
  assert.equal(action('preview',{...request,write:true}).status,'invalid')
  const preview=action('preview',request)
  assert.equal(preview.status,'ok')
  assert.equal(preview.policy.sandbox,sandbox)
  assert.equal(preview.policy.approval,approval)
  const reviewed={...request,revision:preview.revision}
  assert.equal(action('apply',{...reviewed,preset:preset==='full'?'read':'full'}).status,'stale')
  const key=action('apply',reviewed).connection
  assert.equal(action('inspect',{action:'policy',key}).status,'inactive')
  assert.equal(action('inspect',{action:'details',key}).connection.state,'inactive')
  const redirect=await attempt.complete()
  const code=new URL(redirect.headers.get('location')!).searchParams.get('code')!
  const auth=await f.form({client_id,grant_type:'authorization_code',code,redirect_uri:callback,code_verifier:verifier})
  const {access_token}=await auth.json() as {access_token:string}
  const rpc=async(method:string,params:object)=>{
    const r=await f.mcp(access_token,mcpCall(method,params))
    return (await r.json() as Record<string,any>).result
  }
  assert.deepEqual(action('inspect',{action:'policy',key}).policy,preview.policy)
  assert.equal(action('inspect',{action:'details',key}).grants.length,0)
  assert.ok((await rpc('tools/list',{})).tools.every((tool:any)=>!('agent' in tool.inputSchema.properties)))
  const call=await rpc('tools/call',{name:'pc_read',arguments:read})
  assert.equal(JSON.parse(call.content[0].text).text,'active')
})

async function setup(t:TestContext) {
  const f=await engine(t,{}, {},false,Date.now)
  const c=await f.connect()
  const key=hash(c.connection).slice(0,12)
  const action=(step:string,body:object)=>manageConnection(step,{...body,key}) as Record<string,any>
  const inspect=()=>action('inspect',{action:'policy'})
  const queue=()=>action('inspect',{action:'approvals'}).items
  const decide=(id:string,allow:boolean)=>action('apply',{action:'decide',id,allow})
  const review=(policy:object|null)=>{
    const body={action:'policy',baseline:inspect().baseline,policy}
    return {...body,revision:action('preview',body).revision}
  }
  const save=(policy:object|null)=>{
    const body=review(policy)
    assert.ok(body.revision)
    assert.equal(action('apply',body).status,'ok')
    return inspect().policy
  }
  const policy=(sandbox='workspace-write',approval='on-request')=>
    ({sandbox,approval,projects:[{path:f.project}]})
  const call=async (name:string,args:object,session='A',windowId?:string)=>{
    const result=await c.rpc('tools/call',{name,arguments:args,_meta:{'openai/session':session,...(windowId&&{windowId})}})
    return JSON.parse(result.content[0].text)
  }
  return {...f,c,key,action,inspect,queue,decide,review,save,policy,call}
}
const write={path:'made.txt',op:'make',content:'one',mode:'create'}
const command={op:'run',program:process.execPath,args:['-e','console.log(123)'],waitSeconds:10}

test('project instructions go along without asking, once per session and version, unless the owner leaves the file out',async t=>{
  const f=await setup(t)
  const repo=join(f.root,'another')
  const path=join(repo,'src')
  mkdirSync(path,{recursive:true})
  const file=join(repo,'AGENTS.md')
  writeFileSync(file,'first rules')
  f.save(f.policy('danger-full-access','never'))
  const list=()=>f.action('inspect',{action:'guidance'}).items
  const send=(id:string,send:boolean)=>f.action('apply',{action:'guidance',id,send}).status
  const script={script:'return await tools.pc_read({path:'+JSON.stringify(path)+'})'}
  const nested=await f.call('pc_code',script)
  assert.deepEqual(nested.projectGuidance,[{source:file,text:'first rules'}])
  assert.equal(nested.value.projectGuidance,undefined)
  assert.equal((await f.call('pc_read',read)).projectGuidance,undefined)
  assert.equal((await f.call('pc_read',{path})).projectGuidance,undefined)
  assert.deepEqual((await f.call('pc_read',{path},'B')).projectGuidance,nested.projectGuidance)
  // Another worker of the same conversation has not seen the rules yet.
  assert.deepEqual((await f.call('pc_read',{path},'A','new-worker:0')).projectGuidance,nested.projectGuidance)
  assert.equal((await f.call('pc_read',{path},'A','new-worker:0')).projectGuidance,undefined)
  const [item]=list()
  assert.deepEqual([item.path,item.send,item.readable,item.changed],[file,true,true,Math.round(statSync(file).mtimeMs)])
  assert.equal(f.action('preview',{action:'guidance',id:item.id}).text,'first rules')
  writeFileSync(file,'second rules')
  assert.equal((await f.call('pc_read',{path})).projectGuidance[0].text,'second rules')
  assert.equal((await f.call('pc_read',{path})).projectGuidance,undefined)

  // The choice holds for the path: a changed file stays out, also after the policy was saved again or off for a while.
  assert.equal(send(item.id,false),'ok')
  // A press asks for the opposite of what the list showed. The same one again, or one made elsewhere before it, has nothing to change.
  assert.equal(send(item.id,false),'changed')
  writeFileSync(file,'third rules')
  const ignored=await f.call('pc_read',{path})
  assert.equal(ignored.projectGuidance,undefined)
  assert.deepEqual(ignored.projectGuidanceIgnored,[file])
  assert.doesNotMatch(JSON.stringify(ignored),/third rules/)
  f.save(null)
  const {agent}=f.save(f.policy('danger-full-access','never'))
  await until(()=>!f.c.client(agent).worker())
  assert.deepEqual((await f.call('pc_read',{path})).projectGuidanceIgnored,[file])
  assert.deepEqual(list().map((x:any)=>[x.id,x.send]),[[item.id,false]])
  // Sent again: also to a session that had this version before it was told to ignore it.
  assert.equal(send(item.id,true),'ok')
  assert.equal((await f.call('pc_read',{path})).projectGuidance[0].text,'third rules')
  assert.equal(send(item.id,false),'ok')
  assert.deepEqual((await f.call('pc_read',{path})).projectGuidanceIgnored,[file])
  assert.equal(send(item.id,true),'ok')
  assert.equal((await f.call('pc_read',{path})).projectGuidance[0].text,'third rules')
  assert.equal(send(randomUUID(),true),'changed')
  assert.equal(f.action('apply',{action:'guidance',id:item.id}).status,'invalid')
})

test('every AGENTS.md from the repository root down to the work location counts, the top one first',async t=>{
  const f=await setup(t)
  const repo=join(f.root,'repo'), lib=join(repo,'lib'), deep=join(lib,'deep'), other=join(repo,'other')
  for (const folder of [join(repo,'.git'),deep,other]) mkdirSync(folder,{recursive:true})
  const top=join(repo,'AGENTS.md'), inner=join(lib,'AGENTS.md')
  writeFileSync(top,'top rules '+'x'.repeat(10_000))
  writeFileSync(inner,'inner rules')
  // Above the repository, beside the way down, and a link, which hides no other file.
  writeFileSync(join(f.root,'AGENTS.md'),'above')
  writeFileSync(join(other,'AGENTS.md'),'beside')
  writeFileSync(join(f.root,'linked.md'),'linked')
  linkSync(join(f.root,'linked.md'),join(deep,'AGENTS.md'))
  f.save(f.policy('danger-full-access','never'))
  const at=async(path:string,session:string)=>(await f.call('pc_read',{path},session)).projectGuidance?.map((g:any)=>g.source)
  assert.deepEqual(await at(deep,'B'),[top,inner])
  const items=()=>f.action('inspect',{action:'guidance'}).items.map((r:any)=>[r.path,r.readable])
  assert.deepEqual(items(),[[top,true],[inner,true]])
  assert.deepEqual(await at(repo,'C'),[top])
  assert.deepEqual(await at(deep,'C'),[inner])
  writeFileSync(top,'x'.repeat(guidanceBytes+1))
  assert.deepEqual(await at(deep,'D'),[inner])
  assert.deepEqual(items(),[[top,false],[inner,true]])
})

test('discovery respects workspace, repository and file safety boundaries',async t=>{
  const f=await setup(t)
  const list=()=>f.action('inspect',{action:'guidance'}).items
  f.save(f.policy())
  const outside=join(f.root,'outside')
  mkdirSync(outside)
  writeFileSync(join(outside,'AGENTS.md'),'outside')
  await f.call('pc_read',{path:outside})
  assert.equal(f.decide(f.queue()[0].id,true).status,'ok')
  await f.call('pc_read',{path:outside})
  assert.deepEqual(list(),[])
  const src=join(f.project,'lib')
  mkdirSync(join(src,'.git'),{recursive:true})
  writeFileSync(join(f.project,'AGENTS.md'),'parent')
  await f.call('pc_read',{path:'lib'})
  assert.deepEqual(list(),[])
  const file=join(src,'AGENTS.md')
  linkSync(join(outside,'AGENTS.md'),file)
  await f.call('pc_read',{path:'lib'})
  assert.deepEqual(list(),[])
  renameSync(file,file+'.bak')
  writeFileSync(file,'nested')
  await f.call('pc_read',{path:'lib'})
  assert.deepEqual(list().map((r:any)=>r.path),[file])
  const other=await f.connect()
  const foreign=hash(other.connection).slice(0,12)
  const current=manageConnection('inspect',{action:'policy',key:foreign}) as any
  const req={action:'policy',key:foreign,baseline:current.baseline,policy:f.policy()}
  const plan=manageConnection('preview',req) as any
  assert.equal((manageConnection('apply',{...req,revision:plan.revision}) as any).status,'ok')
  assert.equal((manageConnection('preview',{action:'guidance',key:foreign,id:list()[0].id}) as any).status,'changed')
})

test('policies are reviewed, scoped, and pause old grants without replacing them',async t=>{
  const f=await setup(t)
  const old=await f.c.add('writer')
  assert.equal(f.inspect().policy,null)
  assert.equal(f.action('preview',{action:'policy',baseline:f.inspect().baseline,policy:{...f.policy(),projects:[]}}).status,'invalid')
  const review=f.review(f.policy())
  assert.equal(f.action('apply',{...review,policy:f.policy('danger-full-access')}).status,'changed')
  assert.equal(f.action('apply',review).status,'ok')
  assert.equal(f.action('apply',review).status,'changed')
  await old.error('pc_read',read,'denied')
  const list=await f.c.rpc('tools/list',{})
  const {tools}=list
  assert.ok(Buffer.byteLength(JSON.stringify(list))<=21800)
  assert.ok(tools.every((tool:any)=>tool.description.includes('Project 1-relative or local drive-absolute paths.')))
  // The refusal carries the full instruction, so the list says it once.
  assert.deepEqual(tools.filter((tool:any)=>tool.description.includes('Pending approval? Ask owner; retry unchanged only if approved.')).map((tool:any)=>tool.name),['pc_code'])
  assert.ok(tools.every((tool:any)=>!tool.inputSchema.required.includes('agent') && !('agent' in tool.inputSchema.properties) && !/omit agent/i.test(tool.description)))
  assert.equal((await f.call('pc_read',read)).text,'original')
  // A client with the tool list of before fills in an ID it has elsewhere: nothing runs under it, and it is told what to do.
  for (const agent of ['dw23176d1e16a1d617cd69e61c','Not a name'])
    assert.deepEqual((await f.call('pc_write',{...write,agent})).error,
      {code:'invalid',message:'agent: this connection has no agent of that name. Nothing was run. Repeat the call without agent.'})
  assert.equal(existsSync(join(f.project,write.path)),false)
  const seen=readFileSync(join(f.home,'agents',f.c.connection,f.inspect().policy.agent,'log.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l))
  assert.deepEqual(seen.map(l=>[l.tool,l.code]),[['pc_read','ok'],['pc_write','invalid'],['pc_write','invalid']])
  assert.equal((await f.call('pc_read',{...read,agent:f.inspect().policy.agent})).text,'original')
  assert.ok((await f.call('pc_write',write)).version)
  assert.equal(readFileSync(join(f.project,write.path),'utf8'),'one')
  f.save(null)
  assert.equal((await old.ok('pc_read',read)).text,'original')
})

test('a drive that came or went since the review is told apart from a changed policy, and only the drives on show are applied',async t=>{
  const f=await setup(t),own=parse(f.project).root.toUpperCase(),other=[...'CDEFGHIJ'].map(letter=>letter+':\\').find(root=>root!==own && existsSync(root))
  if (!other) return t.skip('this PC has one drive')
  // What Windows lists, as if a drive had been plugged in or taken out. Nothing of this PC is touched.
  let connected=[own]
  const real=childProcess.execFileSync
  t.mock.method(childProcess,'execFileSync',(file:string,args:string[],...rest:unknown[])=>
    /cscript\.exe$/i.test(file) && args.at(-1)==='list' ? connected.map(root=>root[0]).join('\r\n') : Reflect.apply(real,childProcess,[file,args,...rest]))
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()})
  const saved=()=>{const db=openDatabase();try {return readPolicy(db,f.c.connection)} finally {db.close()}}
  const reaches=()=>saved()?.drives.map(d=>d.path)
  const one=[own],both=[own,other].sort()
  for (const [sandbox,approval] of [['danger-full-access','never'],['workspace-write','on-request']])
    for (const [then,now] of [[one,both],[both,one]] as const) {
      connected=[...then]
      const review=f.review(f.policy(sandbox,approval))
      connected=[...now]
      assert.equal(f.action('apply',review).status,'drives',sandbox)
      assert.equal(saved(),undefined)
      // Another policy is a change, whatever the drives.
      assert.equal(f.action('apply',{...review,policy:f.policy('read-only')}).status,'changed')
      assert.equal(f.action('apply',f.review(f.policy(sandbox,approval))).status,'ok')
      assert.deepEqual(reaches(),now)
      assert.equal(f.action('apply',review).status,'changed')
      f.save(null)
    }
  // Without a use for them the drives refuse nothing.
  connected=[...one]
  const review=f.review(f.policy('workspace-write','never'))
  connected=[...both]
  assert.equal(f.action('apply',review).status,'ok')
  assert.deepEqual(reaches(),[])

  // The review names what is reached anew and what no longer is. Another drive under the same letter is another drive.
  const seen=()=>{
    const {drives,newDrives,lostDrives}=f.action('preview',{action:'policy',baseline:f.inspect().baseline,policy:f.policy('workspace-write','always')})
    return {drives,newDrives,lostDrives}
  }
  f.save(f.policy())
  assert.deepEqual(seen(),{drives:both,newDrives:[],lostDrives:[]})
  connected=[...one]
  assert.deepEqual(seen(),{drives:one,newDrives:[],lostDrives:[other]})
  connected=[...both]
  const db=openDatabase(),{drives,journal:_,edition:__,...rest}=saved()!
  try {savePolicy(db,f.c.connection,{...rest,drives:drives.map(d=>d.path===other ? {...d,ino:d.ino+'1'} : d)})} finally {db.close()}
  assert.deepEqual(seen(),{drives:both,newDrives:[other],lostDrives:[other]})
})

test('instructions leave access alone, and a replaced work folder serves neither its files nor its instructions',async t=>{
  const f=await setup(t)
  writeFileSync(join(f.project,'AGENTS.md'),'project rules')
  f.save(f.policy('read-only','never'))
  assert.equal((await f.call('pc_read',read)).projectGuidance[0].text,'project rules')
  assert.equal((await f.call('pc_write',write)).error.code,'denied')
  assert.equal(f.queue().length,0)
  renameSync(f.project,f.project+'-old')
  mkdirSync(f.project)
  writeFileSync(join(f.project,'AGENTS.md'),'replacement')
  const refused=await f.call('pc_read',read,'new')
  assert.equal(refused.error.code,'denied')
  assert.doesNotMatch(JSON.stringify(refused),/replacement/)
  const [item]=f.action('inspect',{action:'guidance'}).items
  assert.deepEqual([item.readable,f.action('preview',{action:'guidance',id:item.id}).text],[false,null])
})

test('one work folder that is gone keeps every call refused, and the owner sees which',async t=>{
  const f=await setup(t)
  const second=join(f.root,'second')
  mkdirSync(second)
  f.save({...f.policy('read-only','never'),projects:[{path:f.project},{path:second}]})
  const unusable=()=>['policy','details'].map(action=>f.action('inspect',{action}).unusable)
  assert.deepEqual(unusable(),[[],[]])
  renameSync(second,second+'-moved')
  assert.deepEqual((await f.call('pc_read',read)).error,{code:'denied',message:'Access unavailable. This call changed nothing.'})
  assert.deepEqual(unusable(),[[second],[second]])
  // Another folder of the same name is not the reviewed one either.
  mkdirSync(second)
  assert.equal((await f.call('pc_read',read)).error.code,'denied')
  assert.deepEqual(unusable(),[[second],[second]])
  rmSync(second,{recursive:true})
  renameSync(second+'-moved',second)
  assert.equal((await f.call('pc_read',read)).text,'original')
  assert.deepEqual(unusable(),[[],[]])
})

test('a record in use for a moment refuses nothing for good, a damaged one is shown and replaced by the same policy',async t=>{
  const f=await setup(t)
  const policy=f.policy('danger-full-access','never')
  f.save(policy)
  assert.equal((await f.call('pc_exec',command)).status,'exited')
  const [{grant}]=[...f.workers.values()] as [any]
  const file=join(f.home,'agents',f.c.connection,grant.agent,'policy-'+grant.policyEpoch,'journal.db')
  const stop=async()=>{for (const worker of f.workers.values()) {worker.child.kill(); await worker.closed}}
  const damaged=()=>[...['policy','details'].map(action=>f.action('inspect',{action}).damaged),inventory(Date.now)[0]!.damaged]
  // Another program has the file to itself, as a backup does.
  await stop()
  const held=openSync(file,constants.O_RDONLY|0x10000000)
  const {error}=await f.call('pc_read',read)
  closeSync(held)
  assert.equal(error.code,'busy')
  assert.match(error.message,/record.*in use.*This call changed nothing/)
  await until(()=>!f.workers.size)
  assert.equal((await f.call('pc_exec',command)).earlierRun,true)
  assert.deepEqual(damaged(),[false,false,false])

  await stop()
  writeFileSync(file,Buffer.alloc(statSync(file).size))
  assert.equal((await f.call('pc_read',read)).error.code,'denied')
  assert.deepEqual(damaged(),[true,true,true])
  f.save(policy)
  assert.deepEqual(damaged(),[false,false,false])
  await until(()=>!f.workers.size)
  assert.equal((await f.call('pc_exec',command)).earlierRun,undefined)
})

test('read-only project folders accept one trailing separator',async t=>{
  const f=await setup(t)
  f.save(f.policy('read-only','on-request'))
  const dir=join(f.project,'docs')
  mkdirSync(dir)
  writeFileSync(join(dir,'note.txt'),'approved text')
  writeFileSync(join(dir,'AGENTS.md'),'Project notes')

  for (const [kind,base,file] of [['relative','docs','docs/note.txt'],['absolute',dir,join(dir,'note.txt')]] as const) {
    for (const [tool,pattern] of [['pc_glob','*.txt'],['pc_grep','approved text']] as const) {
      for (const [i,end] of ['', '/', '\\'].entries()) await t.test(`${kind} ${tool} docs${end}`,async()=>{
        // Instructions are delivered once per session. Check every spelling on its own.
        const result=await f.call(tool,{path:base+end,pattern},`${kind}-${tool}-${i}`)
        assert.ok(!result.error,JSON.stringify(result.error))
        const files=result.files ?? result.matches.map((hit:{path:string})=>hit.path)
        assert.deepEqual(files,[file])
        assert.deepEqual(result.projectGuidance,[{source:join('docs','AGENTS.md'),text:'Project notes'}])
      })
    }
    for (const end of ['', '/', '\\']) {
      const result=await f.call('pc_read',{path:base+end},`${kind}-pc_read-${end}`)
      assert.deepEqual(result.entries?.map((e:{name:string})=>e.name),['AGENTS.md','note.txt'],JSON.stringify(result))
      assert.deepEqual(result.projectGuidance,[{source:join('docs','AGENTS.md'),text:'Project notes'}])
    }
  }
  assert.equal(f.queue().length,0)
  // Outside the project the question to the owner keeps the path as it was asked.
  const outside=join(f.root,'elsewhere')+'\\'
  mkdirSync(outside)
  assert.match((await f.call('pc_read',{path:outside})).error.message,/approval pending/)
  assert.equal(f.queue().length,1)
  assert.match(JSON.stringify(f.queue()[0]),/elsewhere\\{4}/)
})

test('a file that is gone leaves the list, a choice of the owner stays, and a full list makes room',async t=>{
  const f=await setup(t)
  f.save(f.policy('read-only','never'))
  const [one,two]=['one','two'].map(name=>{
    const dir=join(f.project,name)
    mkdirSync(dir)
    writeFileSync(join(dir,'AGENTS.md'),'rules')
    return dir
  }) as [string,string]
  for (const path of ['one','two']) assert.ok((await f.call('pc_read',{path})).projectGuidance)
  const list=()=>f.action('inspect',{action:'guidance'}).items.map((x:any)=>[basename(join(x.path,'..')),x.send,x.changed===null])
  const {id}=f.action('inspect',{action:'guidance'}).items.find((x:any)=>x.path===join(two,'AGENTS.md'))
  assert.equal(f.action('apply',{action:'guidance',id,send:false}).status,'ok')
  for (const dir of [one,two]) rmSync(dir,{recursive:true})
  assert.deepEqual(list(),[['two',false,true]])
  mkdirSync(two)
  writeFileSync(join(two,'AGENTS.md'),'new rules')
  const back=await f.call('pc_read',{path:'two'})
  assert.deepEqual([back.projectGuidance,back.projectGuidanceIgnored],[undefined,[join('two','AGENTS.md')]])

  const db=openDatabase()
  try {
    const paths=Array.from({length:130},(_,i)=>join(f.project,'many'+i))
    transaction(db,()=>{ for (const [i,path] of paths.entries()) {
      mkdirSync(path)
      writeFileSync(join(path,'AGENTS.md'),'rules')
      assert.equal(observeGuidance(db,f.c.connection,join(path,'AGENTS.md'),'digest',i),true)
    } })
    const names=list().map((x:any)=>x[0])
    assert.equal(names.length,129)
    assert.ok(names.includes('two') && names.includes('many129') && !names.includes('many0'))
  } finally { db.close() }
})

test('approval binds arguments and caller, applies once, and policy changes discard outstanding decisions',async t=>{
  const f=await setup(t)
  f.save(f.policy('read-only'))
  const result=await f.call('pc_write',write)
  assert.match(result.error.message,/approval pending/)
  const [request]=f.queue()
  assert.equal(request.reason,'readonly')
  assert.equal(f.inspect().pending,1)
  assert.equal(f.decide(request.id,true).status,'ok')
  assert.equal(f.decide(request.id,true).status,'changed')
  assert.ok(!existsSync(join(f.project,write.path)))
  assert.equal((await f.call('pc_write',write,'B')).error.code,'denied')
  assert.equal((await f.call('pc_write',{...write,content:'two'})).error.code,'denied')
  assert.ok((await f.call('pc_write',write)).version)
  assert.equal((await f.call('pc_write',write)).error.code,'denied')
  const [stale]=f.queue()
  f.save(f.policy('workspace-write','always'))
  assert.equal(f.decide(stale.id,true).status,'changed')
  assert.equal(f.queue().length,0)
})

test('workspace gates out-of-project access, arbitrary commands and nested script calls',async t=>{
  const f=await setup(t)
  f.save(f.policy())
  const outside=join(f.root,'outside.txt')
  writeFileSync(outside,'outside')
  const nested={script:'return await tools.pc_read({path:'+JSON.stringify(outside)+'})'}
  const answer=await f.call('pc_code',nested)
  assert.equal(answer.value.error.code,'denied')
  const [request]=f.queue()
  assert.equal(request.reason,'outside')
  assert.equal(f.decide(request.id,true).status,'ok')
  assert.equal((await f.call('pc_code',nested)).value.text,'outside')
  // A picture is read under the same rule.
  assert.equal((await f.call('pc_view',{path:outside})).error.code,'denied')
  const [look]=f.queue()
  assert.equal(look.reason,'outside')
  assert.equal(f.decide(look.id,false).status,'ok')
  assert.equal((await f.call('pc_exec',command)).error.code,'denied')
  const [execute]=f.queue()
  assert.equal(execute.reason,'command')
  assert.equal(f.decide(execute.id,true).status,'ok')
  assert.equal((await f.call('pc_exec',command)).code,0)
})

test('full access handles absolute file paths without requiring a new agent per folder',async t=>{
  const f=await setup(t)
  const {agent}=f.save(f.policy('danger-full-access','never'))
  const outside=join(f.root,'outside.txt')
  const create={...write,path:outside}
  assert.ok((await f.call('pc_write',create)).version)
  assert.equal((await f.call('pc_read',{path:outside})).text,'one')
  assert.equal((await f.call('pc_exec',command)).code,0)
  assert.equal((await f.call('pc_read',{path:join(f.home,'config.json')})).error.code,'refused_path')
  assert.equal(f.queue().length,0)
  const next=f.save(f.policy('danger-full-access','always'))
  assert.equal(next.agent,agent)
  await until(()=>!f.c.client(agent).worker())
  assert.equal((await f.call('pc_write',write)).error.code,'denied')
  assert.equal(f.queue()[0].reason,'always')
  assert.equal((await f.call('pc_exec',command)).error.code,'denied')
  assert.equal(f.queue()[1].reason,'command')
  assert.equal((await f.call('pc_read',{path:outside})).error.code,'denied')
  assert.equal(f.queue()[2].reason,'outside')
  assert.equal((await f.call('pc_read',read)).text,'original')
})

test('a large result still carries the short notice and the rules that fit, and the others follow with a smaller one',async t=>{
  const f=await setup(t)
  const folders=['kept','left','tiny'].map(name=>{
    const folder=join(f.project,name)
    mkdirSync(folder)
    writeFileSync(join(folder,'AGENTS.md'),name+' '+'x'.repeat(name==='kept'?7000:10))
    return folder
  })
  f.save(f.policy())
  const touch=(n:number,session='same')=>f.call('pc_code',{script:'for (const path of '+JSON.stringify(folders)+') await tools.pc_read({path});return "y".repeat('+n+')'},session)
  assert.equal((await touch(1,'first')).projectGuidance.length,3)
  const {id}=f.action('inspect',{action:'guidance'}).items.find((x:any)=>x.path.includes('left'))
  assert.equal(f.action('apply',{action:'guidance',id,send:false}).status,'ok')
  const large=await touch(44000)
  assert.equal(large.value.length,44000)
  assert.deepEqual(large.projectGuidance.map((g:any)=>g.source),[join('tiny','AGENTS.md')])
  assert.equal(large.projectGuidanceIgnored.length,1)
  const small=await touch(1)
  assert.equal(small.projectGuidance.length,1)
  assert.match(small.projectGuidance[0].text,/^kept/)
})

test('a tools-only connection gets the tools and access rules but no working guide or project rules',async t=>{
  const f=await setup(t)
  const sub=join(f.project,'sub')
  mkdirSync(sub)
  writeFileSync(join(f.project,'AGENTS.md'),'root rules')
  f.save(f.policy())
  const seen=async()=>{
    const {tools}=await f.c.rpc('tools/list',{})
    return {tools:tools.map((x:any)=>x.name),text:tools.map((x:any)=>x.description).join('\n'),
      start:(await f.c.rpc('server/discover',{})).instructions as string|undefined}
  }
  const harness=await seen()
  assert.equal(harness.text.split(workingGuide).length,2)
  assert.match(harness.text,/projectGuidanceIgnored/)
  assert.doesNotMatch(harness.start!,/root rules/)
  await f.run('harness','off','--json')
  const plain=await seen()
  assert.deepEqual(plain.tools,harness.tools)
  assert.match(plain.text,/Connection policy: workspace-write/)
  assert.doesNotMatch(plain.text,/projectGuidance|AGENTS\.md/)
  assert.equal(plain.start,undefined)
  // A file found while working stays listed for the owner, and the agent gets it only in harness mode.
  assert.equal((await f.call('pc_read',read)).projectGuidance,undefined)
  const listed=f.action('inspect',{action:'guidance'})
  assert.deepEqual([listed.harness,listed.items.length],[false,1])
  await f.run('harness','on','--json')
  assert.equal((await f.call('pc_read',read)).projectGuidance[0].text,'root rules')
})

test('the owner sees how many requests wait on each policy connection, and reading it changes nothing',async t=>{
  const f=await setup(t)
  const waiting=(now?:()=>number)=>waitingForOwner('inspect',{action:'waiting'},now)
  assert.deepEqual(waiting(),{status:'ok',items:[]})
  assert.equal(waitingForOwner('apply',{action:'waiting'}).status,'invalid')
  f.save(f.policy())
  writeFileSync(join(f.project,'AGENTS.md'),'rules')
  await f.call('pc_read',read)
  await f.call('pc_exec',command)
  const item={key:f.key,label:f.c.label,approvals:1}
  assert.deepEqual(waiting(),{status:'ok',items:[item]})
  // After five minutes the request is no longer counted, but only opening the queue removes it.
  assert.deepEqual(waiting(()=>Date.now()+301_000).items,[])
  assert.equal(f.queue().length,1)
  f.save(null)
  assert.deepEqual(waiting().items,[])
})

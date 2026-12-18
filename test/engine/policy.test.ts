import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { hash } from '../../src/state.ts'
import { engine, read, until } from './fixture.ts'
import { callback, registration, setup as setupFront, verifier } from '../fixture.ts'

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
  const request={action:'approve',label:'trial',folders:[folder],commands:'none',write:false,code:attempt.code,preset}
  assert.equal(action('preview',{...request,write:true}).status,'invalid')
  const preview=action('preview',request)
  assert.equal(preview.status,'ok')
  assert.equal(preview.policy.sandbox,sandbox)
  assert.equal(preview.policy.approval,approval)
  assert.equal(preview.policy.projects[0].trusted,false)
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
    const r=await f.mcp(access_token,JSON.stringify({jsonrpc:'2.0',id:1,method,params}),{Accept:'application/json, text/event-stream'})
    return (await r.json() as Record<string,any>).result
  }
  assert.deepEqual(action('inspect',{action:'policy',key}).policy,preview.policy)
  assert.equal(action('inspect',{action:'details',key}).grants.length,0)
  assert.ok((await rpc('tools/list',{})).tools.every((tool:any)=>!tool.inputSchema.required.includes('agent')))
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
  const policy=(sandbox='workspace-write',approval='on-request',trusted=false)=>
    ({sandbox,approval,projects:[{path:f.project,trusted}]})
  const call=async (name:string,args:object,session='A')=>{
    const result=await c.rpc('tools/call',{name,arguments:args,_meta:{'openai/session':session}})
    return JSON.parse(result.content[0].text)
  }
  return {...f,c,key,action,inspect,queue,decide,review,save,policy,call}
}
const write={path:'made.txt',op:'make',content:'one',mode:'create'}
const command={op:'run',program:process.execPath,args:['-e','console.log(123)'],waitSeconds:10}

test('discover the nearest project instructions, bind review to content and serve only matching sessions',async t=>{
  const f=await setup(t)
  const repo=join(f.root,'another')
  const path=join(repo,'src')
  mkdirSync(path,{recursive:true})
  const file=join(repo,'AGENTS.md')
  writeFileSync(file,'private rules')
  const p=f.save(f.policy('danger-full-access','never'))
  const list=()=>f.action('inspect',{action:'guidance'}).items
  const review=(id:string)=>f.action('preview',{action:'guidance',id})
  const apply=(id:string,revision:string,decision:string)=>f.action('apply',{action:'guidance',id,revision,decision})
  const first=await f.call('pc_read',{path})
  assert.equal(first.projectGuidancePending,true)
  assert.doesNotMatch(JSON.stringify(first),/private rules/)
  assert.equal(f.action('inspect',{action:'details'}).guidancePending,1)
  const [item]=list()
  assert.equal(item.path,file)
  assert.equal(item.state,'pending')
  assert.equal(item.text,undefined)
  const preview=review(item.id)
  assert.equal(preview.text,'private rules')
  writeFileSync(file,'approved rules')
  assert.equal(apply(item.id,preview.revision,'allow').status,'changed')
  assert.equal(apply(item.id,review(item.id).revision,'allow').status,'ok')
  assert.equal(f.inspect().guidancePending,0)
  assert.deepEqual(f.inspect().policy,p)
  assert.equal((await f.call('pc_read',read)).projectGuidance,undefined)
  const script={script:'return await tools.pc_read({path:'+JSON.stringify(path)+'})'}
  const nested=await f.call('pc_code',script)
  assert.deepEqual(nested.projectGuidance,[{source:file,text:'approved rules'}])
  assert.equal(nested.value.projectGuidance,undefined)
  assert.equal((await f.call('pc_read',{path})).projectGuidance,undefined)
  assert.deepEqual((await f.call('pc_read',{path},'B')).projectGuidance,nested.projectGuidance)
  writeFileSync(file,'unreviewed change')
  const changed=await f.call('pc_read',{path},'C')
  assert.equal(changed.projectGuidancePending,true)
  assert.doesNotMatch(JSON.stringify(changed),/unreviewed change/)
  assert.equal(list().length,1)
  const [{id}]=list()
  assert.notEqual(id,item.id)
  assert.equal(review(item.id).status,'changed')
  assert.equal(apply(id,review(id).revision,'ignore').status,'ok')
  const ignored=await f.call('pc_read',{path})
  assert.equal(ignored.projectGuidancePending,undefined)
  assert.equal(ignored.projectGuidance,undefined)
  assert.equal(list()[0].state,'ignore')
  renameSync(file,file+'.old')
  const missing=review(id)
  assert.equal(missing.text,null)
  assert.equal(apply(id,missing.revision,'allow').status,'changed')
  assert.equal(apply(id,missing.revision,'forget').status,'ok')
  assert.deepEqual(list(),[])
})

test('turning off automatic instructions cannot restore an older file approval',async t=>{
  const f=await setup(t)
  writeFileSync(join(f.project,'AGENTS.md'),'root rules')
  const p=f.save(f.policy())
  assert.equal((await f.call('pc_read',read)).projectGuidancePending,true)
  const [{id}]=f.action('inspect',{action:'guidance'}).items
  const req={action:'guidance',id}
  const {revision}=f.action('preview',req)
  assert.equal(f.action('apply',{...req,revision,decision:'allow'}).status,'ok')
  assert.equal((await f.call('pc_read',read)).projectGuidance[0].text,'root rules')
  f.save(f.policy('workspace-write','on-request',true))
  assert.deepEqual(f.action('inspect',{action:'guidance'}).items,[])
  await until(()=>!f.c.client(p.agent).worker())
  f.save(f.policy())
  const next=await f.call('pc_read',read,'new')
  assert.equal(next.projectGuidancePending,true)
  assert.equal(next.projectGuidance,undefined)
})

test('discovery respects workspace, repository, manual trust and file safety boundaries',async t=>{
  const f=await setup(t)
  const list=()=>f.action('inspect',{action:'guidance'}).items
  const p=f.save(f.policy())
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
  f.save(null)
  await until(()=>!f.c.client(p.agent).worker())
  f.save(f.policy('workspace-write','on-request',true))
  await f.call('pc_read',read)
  assert.deepEqual(list(),[])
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
  const tools=(await f.c.rpc('tools/list',{})).tools
  assert.ok(tools.every((tool:any)=>!tool.inputSchema.required.includes('agent')))
  assert.equal((await f.call('pc_read',read)).text,'original')
  assert.equal((await f.call('pc_read',{...read,agent:'unknown'})).error.code,'denied')
  assert.ok((await f.call('pc_write',write)).version)
  assert.equal(readFileSync(join(f.project,write.path),'utf8'),'one')
  f.save(null)
  assert.equal((await old.ok('pc_read',read)).text,'original')
})

test('AGENTS.md is opt-in, independent of sandbox and harness, identity-pinned and link safe',async t=>{
  const f=await setup(t)
  const init=async ()=>(await f.c.rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})).instructions??''
  writeFileSync(join(f.project,'AGENTS.md'),'project-policy-example')
  f.save(f.policy('read-only','never'))
  assert.doesNotMatch(await init(),/project-policy-example/)
  f.save(f.policy('read-only','never',true))
  await f.run('harness','off','--json')
  assert.match(await init(),/project-policy-example/)
  assert.equal((await f.call('pc_write',write)).error.code,'denied')
  assert.equal(f.queue().length,0)
  renameSync(f.project,f.project+'-old')
  mkdirSync(f.project)
  writeFileSync(join(f.project,'AGENTS.md'),'replacement')
  assert.doesNotMatch(await init(),/replacement/)
  assert.equal((await f.call('pc_read',read)).error.code,'denied')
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

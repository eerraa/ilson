import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, parse, relative } from 'node:path'
import test from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { manageGrant } from '../../src/grant-management.ts'
import { untilRevoked } from '../../src/core/grant-life.ts'
import { hash } from '../../src/state.ts'
import { engine, read, until } from './fixture.ts'
import { callback, registration, setup, verifier } from '../fixture.ts'
import { mcpCall } from '../mcp-call.ts'

test('one client can opt out of the guide without changing other clients or tool access',async t=>{
  const f=await engine(t,{}, {},false,Date.now)
  const first=await f.connect([])
  const second=await f.connect([])
  const worker=await first.add('reader',[])
  const key=hash(first.connection).slice(0,12)
  const guide=(harness:string)=>apply({action:'guide',key,harness,
    baseline:connection('inspect',{action:'preferences',key}).baseline})
  const instructions=async (client:typeof first)=>(await client.rpc('server/discover',{})).instructions
  const toolGuide=async (client:typeof first)=>(await client.rpc('tools/list',{})).tools
    .find((tool:{name:string})=>tool.name==='pc_code').description
  const initial=await instructions(first)
  assert.ok(initial)
  const original=await toolGuide(first)
  guide('off')
  assert.equal(await instructions(first),undefined)
  assert.notEqual(await toolGuide(first),original)
  assert.equal(await instructions(second),initial)
  assert.equal(await toolGuide(second),original)
  assert.equal((await worker.ok('pc_read',read)).text,'original')
  await f.run('harness','off','--json')
  guide('on')
  assert.equal(await instructions(first),initial)
  assert.equal(await instructions(second),undefined)
  guide('default')
  assert.equal(await instructions(first),undefined)
})

const connection = (step:string, body:object) => manageConnection(step,body) as Record<string,any>
const details = (key:string) => connection('inspect',{action:'details',key})
function apply(body:object) {
  const preview=connection('preview',body)
  assert.equal(preview.status,'ok')
  const result=connection('apply',{...body,revision:preview.revision})
  assert.equal(result.status,'ok')
  return result
}

test('full access requires explicit review, waits for activation and advertises only the managed agent',async t=>{
  const f=await setup(t,false,undefined,{shells:{powershell:null,bash:null}},false,Date.now)
  const folder=join(f.root,'demo')
  mkdirSync(folder)
  writeFileSync(join(folder,read.path),'active')
  apply({action:'open'})
  const registrationReply=await f.post('/register',JSON.stringify({...registration,token_endpoint_auth_method:'none'}),
    {'Content-Type':'application/json'})
  const {client_id}=await registrationReply.json() as {client_id:string}
  const a=await f.attempt(client_id)
  const request={action:'approve',label:'trial',folders:[folder],commands:'all',write:true,key:a.request}
  const limited=connection('preview',request)
  assert.equal(limited.fullAgent,null)
  const full={...request,fullAccess:true}
  assert.equal(connection('apply',{...full,revision:limited.revision}).status,'stale')
  const key=apply(full).connection
  assert.equal(details(key).connection.state,'inactive')
  assert.equal(details(key).grants[0].status,'blocked')
  const redirect=await a.complete()
  const code=new URL(redirect.headers.get('location')!).searchParams.get('code')!
  const auth=await f.form({client_id,grant_type:'authorization_code',code,redirect_uri:callback,code_verifier:verifier})
  const {access_token}=await auth.json() as {access_token:string}
  const rpc=async(method:string,params:object)=>{
    const r=await f.mcp(access_token,mcpCall(method,params))
    return (await r.json() as Record<string,any>).result
  }
  const d=details(key)
  assert.equal(d.fullAgent,'main')
  assert.equal(d.grants[0].expires,untilRevoked)
  assert.equal(d.grants[0].status,'issued')
  const list=await rpc('tools/list',{})
  assert.ok(Buffer.byteLength(JSON.stringify(list))<=21800)
  for (const tool of list.tools) assert.match(tool.description,/agent main if unassigned\./)
  const call=await rpc('tools/call',{name:'pc_read',arguments:{agent:'main',...read}})
  assert.equal(JSON.parse(call.content[0].text).text,'active')
})

test('moving and turning off the managed grant preserves other workers and never recycles their ids',async t=>{
  const f=await engine(t,{}, {},false,Date.now)
  const c=await f.connect()
  const key=hash(c.connection).slice(0,12)
  const existing=await c.add('main',[])
  const scope=(folders:string[],fullAccess:boolean)=>({action:'scope',key,baseline:details(key).baseline,
    folders,fullAccess,write:true,commands:'all'})
  const sub=join(f.project,'sub')
  mkdirSync(sub)
  writeFileSync(join(sub,read.path),'second')
  apply(scope([f.project],true))
  const active=details(key).fullAgent
  assert.equal(active,'main-2')
  const published=await c.rpc('tools/list',{})
  assert.ok(published.tools.every((tool:{description:string})=>tool.description.includes('agent '+active+' if unassigned.')))
  const w=c.client(active)
  assert.equal((await w.ok('pc_read',read)).text,'original')
  await w.ok('pc_exec',{op:'once',program:process.execPath,args:['-e',''],waitSeconds:20})
  const move=connection('preview',scope([sub,f.project],true))
  assert.deepEqual(move.affected,[])
  assert.deepEqual(move.moving,{agent:active,from:f.project,to:sub})
  apply(scope([sub,f.project],true))
  await until(()=>!w.worker())
  assert.equal((await w.ok('pc_read',read)).text,'second')
  // The command ran, and the record that says so belongs to the earlier permissions.
  const {error}=await w.call('pc_job',{op:'once'})
  assert.equal(error.code,'not_found')
  assert.match(error.message,/starts anew when the permissions change, so check the actual files/)
  apply(scope([sub,f.project],false))
  await w.error('pc_read',read,'denied')
  assert.equal(details(key).fullAgent,null)
  assert.equal((await existing.ok('pc_read',read)).text,'original')
  apply(scope([f.project],true))
  assert.equal(details(key).fullAgent,'main-3')
  const edit={action:'edit',agent:'main-3',key,folder:sub,commands:'all',write:true,hours:1,keepExpiry:true,programs:[],catalogs:[]}
  const plan=manageGrant('preview',edit)
  assert.equal(manageGrant('apply',{...edit,revision:plan.revision,tasks:plan.tasks}).status,'ok')
  const retain=scope([f.project,sub],true)
  assert.equal(connection('preview',retain).moving,null)
  assert.equal(apply(retain).fullFolder,sub)
  assert.equal(details(key).grants.find((g:{agent:string})=>g.agent==='main-3').root,sub)
})

test('edit keeps agent and expiry, rechecks the preview and opens an isolated journal in the changed scope',async t=>{
  const f=await engine(t,{}, {},false,Date.now)
  const c=await f.connect()
  const key=hash(c.connection).slice(0,12)
  const agent='current'
  const w=await c.add(agent)
  const before=details(key).grants[0].expires
  assert.equal((await w.ok('pc_read',read)).text,'original')
  const folder=join(f.project,'next')
  mkdirSync(folder)
  writeFileSync(join(folder,read.path),'new')
  const edit={action:'edit',agent,key,folder,commands:'none',write:false,hours:1,keepExpiry:true,programs:[],catalogs:[]}
  const plan=manageGrant('preview',edit)
  assert.equal(plan.status,'ok')
  const submit={...edit,revision:plan.revision,tasks:plan.tasks}
  assert.equal(manageGrant('apply',{...submit,write:true}).status,'stale')
  assert.equal(manageGrant('apply',submit).expires,before)
  assert.equal(manageGrant('apply',submit).status,'stale')
  await until(()=>!w.worker())
  assert.equal((await w.ok('pc_read',read)).text,'new')
  assert.ok(existsSync(join(w.state,'scope-1','journal.db')))
  assert.equal(details(key).grants[0].write,false)
  assert.equal(manageGrant('inspect',{action:'inspect',agent,key}).renewable,true)
})

test('trusted drive permits project files while the worker and owner state stay excluded',async t=>{
  const f=await engine(t,{}, {},false,Date.now)
  const c=await f.connect([])
  const key=hash(c.connection).slice(0,12)
  const root=parse(f.project).root
  const path=(name:string)=>relative(root,name).replaceAll('\\','/')
  const baseline=()=>connection('inspect',{action:'preferences',key}).baseline
  assert.equal(connection('preview',{action:'trust',key,baseline:baseline(),folder:root.slice(0,2)}).status,'invalid')
  apply({action:'trust',key,baseline:baseline(),folder:root})
  const w=c.client('trusted-1')
  const file={path:path(join(f.project,read.path))}
  assert.equal((await w.ok('pc_read',file)).text,'original')
  await w.ok('pc_write',{path:path(join(f.project,'result.txt')),mode:'create',content:'created',op:'write-a'})
  await w.error('pc_read',{path:path(join(f.home,'config.json'))},'refused_path')
  await w.error('pc_read',{path:path(w.state)},'refused_path')
  apply({action:'trust',key,baseline:baseline(),agent:'trusted-1',folder:null})
  await w.error('pc_read',file,'denied')
})

test('persistent grant is explicit and can be shortened or ended by its owner',async t=>{
  const f=await engine(t,{}, {},false,Date.now)
  const c=await f.connect()
  const key=hash(c.connection).slice(0,12)
  const add={key,action:'add',agent:'writer',folder:f.project,commands:'none',write:true,hours:1,programs:[],catalogs:[]}
  const body={...add,persistent:true}
  assert.equal(manageGrant('apply',{...body,revision:manageGrant('preview',add).revision}).status,'stale')
  assert.equal(manageGrant('apply',{...body,revision:manageGrant('preview',body).revision}).expires,untilRevoked)
  const edit={...add,action:'edit'}
  const p=manageGrant('preview',edit)
  assert.ok(manageGrant('apply',{...edit,revision:p.revision,tasks:p.tasks}).expires<untilRevoked)
  await f.run('grant','end',c.connection,'writer')
  assert.equal(manageGrant('preview',edit).status,'ended')
})

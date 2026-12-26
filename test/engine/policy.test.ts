import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { workingGuide } from '../../src/core/connection-guide.ts'
import { waitingForOwner } from '../../src/policy-management.ts'
import { hash } from '../../src/state.ts'
import { guidanceBytes } from '../../src/worker/guidance.ts'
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
  const policy=(sandbox='workspace-write',approval='on-request',trusted=false)=>
    ({sandbox,approval,projects:[{path:f.project,trusted}]})
  const call=async (name:string,args:object,session='A',windowId?:string)=>{
    const result=await c.rpc('tools/call',{name,arguments:args,_meta:{'openai/session':session,...(windowId&&{windowId})}})
    return JSON.parse(result.content[0].text)
  }
  return {...f,c,key,action,inspect,queue,decide,review,save,policy,call}
}
const write={path:'made.txt',op:'make',content:'one',mode:'create'}
const command={op:'run',program:process.execPath,args:['-e','console.log(123)'],waitSeconds:10}

test('discover project instructions, bind review to content and serve only matching sessions',async t=>{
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
  // Another worker of the same conversation has not seen the rules yet.
  assert.deepEqual((await f.call('pc_read',{path},'A','new-worker:0')).projectGuidance,nested.projectGuidance)
  assert.equal((await f.call('pc_read',{path},'A','new-worker:0')).projectGuidance,undefined)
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
  assert.deepEqual(ignored.projectGuidanceIgnored,[file])
  assert.equal(list()[0].state,'ignore')
  renameSync(file,file+'.old')
  const missing=review(id)
  assert.equal(missing.text,null)
  assert.equal(apply(id,missing.revision,'allow').status,'changed')
  assert.equal(apply(id,missing.revision,'forget').status,'ok')
  assert.deepEqual(list(),[])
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
  assert.equal((await f.call('pc_read',{path:deep})).projectGuidancePending,true)
  const items=f.action('inspect',{action:'guidance'}).items
  assert.deepEqual(items.map((r:any)=>r.path).sort(),[top,inner].sort())
  for (const {id} of items) {
    const {revision}=f.action('preview',{action:'guidance',id})
    assert.equal(f.action('apply',{action:'guidance',id,revision,decision:'allow'}).status,'ok')
  }
  const at=async(path:string,session:string)=>(await f.call('pc_read',{path},session)).projectGuidance?.map((g:any)=>g.source)
  assert.deepEqual(await at(deep,'B'),[top,inner])
  assert.deepEqual(await at(repo,'C'),[top])
  assert.deepEqual(await at(deep,'C'),[inner])
  writeFileSync(top,'x'.repeat(guidanceBytes+1))
  assert.deepEqual(await at(deep,'D'),[inner])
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
  assert.deepEqual(f.action('inspect',{action:'guidance'}).automatic,[])
  f.save(f.policy('workspace-write','on-request',true))
  const applied=f.action('inspect',{action:'guidance'})
  assert.deepEqual([applied.items,applied.automatic],[[],[join(f.project,'AGENTS.md')]])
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

test('AGENTS.md is opt-in, harness mode only, independent of sandbox, identity-pinned and link safe',async t=>{
  const f=await setup(t)
  const init=async ()=>(await f.c.rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})).instructions??''
  writeFileSync(join(f.project,'AGENTS.md'),'project-policy-example '+'x'.repeat(20_000))
  f.save(f.policy('read-only','never'))
  assert.doesNotMatch(await init(),/project-policy-example/)
  f.save(f.policy('read-only','never',true))
  assert.match(await init(),/project-policy-example/)
  await f.run('harness','off','--json')
  assert.doesNotMatch(await init(),/project-policy-example/)
  await f.run('harness','on','--json')
  assert.equal((await f.call('pc_write',write)).error.code,'denied')
  assert.equal(f.queue().length,0)
  renameSync(f.project,f.project+'-old')
  mkdirSync(f.project)
  writeFileSync(join(f.project,'AGENTS.md'),'replacement')
  assert.doesNotMatch(await init(),/replacement/)
  assert.equal((await f.call('pc_read',read)).error.code,'denied')
})

test('read-only project searches accept one trailing folder separator',async t=>{
  const f=await setup(t)
  f.save(f.policy('read-only','on-request'))
  const dir=join(f.project,'docs')
  mkdirSync(dir)
  writeFileSync(join(dir,'note.txt'),'approved text')
  const guide=join(dir,'AGENTS.md')
  writeFileSync(guide,'Project notes')
  assert.equal((await f.call('pc_read',{path:'docs/note.txt'})).projectGuidancePending,true)
  const [item]=f.action('inspect',{action:'guidance'}).items
  assert.equal(item.path,guide)
  const choice={action:'guidance',id:item.id}
  const {revision}=f.action('preview',choice)
  assert.equal(f.action('apply',{...choice,revision,decision:'allow'}).status,'ok')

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
  }
  assert.equal(f.queue().length,0)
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

test('a large result still carries the short notices and the rules that fit, and the others follow with a smaller one',async t=>{
  const f=await setup(t)
  const folders=['kept','left','tiny'].map(name=>{
    const folder=join(f.project,name)
    mkdirSync(folder)
    writeFileSync(join(folder,'AGENTS.md'),name+' '+'x'.repeat(name==='kept'?7000:10))
    return folder
  })
  f.save(f.policy())
  const touch=(n:number)=>f.call('pc_code',{script:'for (const path of '+JSON.stringify(folders)+') await tools.pc_read({path});return "y".repeat('+n+')'},'same')
  assert.equal((await touch(1)).projectGuidancePending,true)
  for (const item of f.action('inspect',{action:'guidance'}).items) {
    const {revision}=f.action('preview',{action:'guidance',id:item.id})
    assert.equal(f.action('apply',{action:'guidance',id:item.id,revision,decision:item.path.includes('left')?'ignore':'allow'}).status,'ok')
  }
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
  f.save(f.policy('workspace-write','on-request',true))
  const params={protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'example',version:'1.0'}}
  const seen=async()=>{
    const {tools}=await f.c.rpc('tools/list',{})
    return {tools:tools.map((x:any)=>x.name),text:tools.map((x:any)=>x.description).join('\n'),
      start:(await f.c.rpc('initialize',params)).instructions as string|undefined}
  }
  const harness=await seen()
  assert.equal(harness.text.split(workingGuide).length,2)
  assert.match(harness.text,/projectGuidanceIgnored/)
  assert.match(harness.start!,/root rules/)
  await f.run('harness','off','--json')
  const plain=await seen()
  assert.deepEqual(plain.tools,harness.tools)
  assert.match(plain.text,/Connection policy: workspace-write/)
  assert.doesNotMatch(plain.text,/projectGuidance|AGENTS\.md/)
  assert.equal(plain.start,undefined)
  // A file found while working stays listed for the owner, and the agent hears of it only in harness mode.
  f.save(f.policy())
  assert.equal((await f.call('pc_read',read,'plain')).projectGuidancePending,undefined)
  assert.equal(f.action('inspect',{action:'guidance'}).items.length,1)
  await f.run('harness','on','--json')
  assert.equal((await f.call('pc_read',read,'again')).projectGuidancePending,true)
})

test('the owner sees how much waits on each policy connection, and reading it changes nothing',async t=>{
  const f=await setup(t)
  const waiting=(now?:()=>number)=>waitingForOwner('inspect',{action:'waiting'},now)
  assert.deepEqual(waiting(),{status:'ok',items:[]})
  assert.equal(waitingForOwner('apply',{action:'waiting'}).status,'invalid')
  f.save(f.policy())
  writeFileSync(join(f.project,'AGENTS.md'),'rules')
  await f.call('pc_read',read)
  await f.call('pc_exec',command)
  const item={key:f.key,label:f.c.label,approvals:1,instructions:1}
  assert.deepEqual(waiting(),{status:'ok',items:[item]})
  // After five minutes the request is no longer counted, but only opening the queue removes it.
  assert.deepEqual(waiting(()=>Date.now()+301_000).items,[{...item,approvals:0}])
  assert.equal(f.queue().length,1)
  f.save(null)
  assert.deepEqual(waiting().items,[])
})

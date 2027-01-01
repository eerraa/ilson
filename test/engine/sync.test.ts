import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { clientView } from '../../src/client-view.ts'
import { manageConnection } from '../../src/connection-management.ts'
import { manageSync } from '../../src/sync-management.ts'
import { defaultSync } from '../../src/core/sync-store.ts'
import { catalogIndex } from '../../src/worker/sync-catalog.ts'
import { localMcp } from '../../src/local-mcp.ts'
import { localSkills } from '../../src/local-skills.ts'
import { hash } from '../../src/state.ts'
import { engine, until } from './fixture.ts'

async function setup(t:TestContext) {
  const f=await engine(t,{}, {},false,Date.now)
  const install=(name:string)=>{
    const folder=join(f.home,'skills',name)
    mkdirSync(folder,{recursive:true})
    writeFileSync(join(folder,'SKILL.md'),'Instructions for '+name)
  }
  install('example')
  const script=join(f.root,'sample.mjs')
  writeFileSync(script,'process.argv.push("synthetic-stdio","ok");await import('+
    JSON.stringify(new URL('../mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  const server={command:process.execPath,args:[script],cwd:f.root}
  const selected={...server,enabled_tools:['read-text'],reuse:true}
  assert.equal((await localMcp('save',{name:'limited',config:selected})).status,'ok')
  assert.equal((await localMcp('save',{name:'all',config:server})).status,'ok')
  const client=async (sandbox='danger-full-access')=>{
    const c=await f.connect([])
    const key=hash(c.connection).slice(0,12)
    const action=(step:string,body:object)=>manageConnection(step,{key,...body}) as Record<string,any>
    const baseline=action('inspect',{action:'policy'}).baseline
    const body={action:'policy',baseline,policy:{sandbox,approval:sandbox==='danger-full-access'?'never':'on-request',
      projects:[{path:f.project}]}}
    assert.equal(action('apply',{...body,revision:action('preview',body).revision}).status,'ok')
    const sync=async (changes:object)=>{
      const input={key,action:'sync'}
      const {baseline}=await manageSync('inspect',input)
      const draft={...input,baseline,...defaultSync(),harness:'default',...changes}
      const {revision}=await manageSync('preview',draft)
      assert.equal((await manageSync('apply',{...draft,revision})).status,'ok')
    }
    const run=async (script:string)=>{
      const result=await c.rpc('tools/call',{name:'pc_code',arguments:{script}})
      const answer=JSON.parse(result.content[0].text)
      assert(!result.isError,JSON.stringify(answer.error))
      return answer.value
    }
    const names=async()=>await run('return ALL_TOOLS.map(t=>t.name)') as string[]
    return {key,action,sync,run,names,rpc:c.rpc}
  }
  return {...f,install,client}
}

test('the manager shows a connection exactly the text its client gets',async t=>{
  const f=await setup(t)
  const check=async(c:{key:string,rpc:Function},policy:boolean,harness:boolean)=>{
    const view=await clientView('inspect',{action:'sent',key:c.key})
    assert.deepEqual([view.status,view.policy,view.harness],['ok',policy,harness])
    assert.equal(view.instructions,(await c.rpc('server/discover',{})).instructions??'')
    const code=(await c.rpc('tools/list',{})).tools.find((x:{name:string})=>x.name==='pc_code').description as string
    if (view.tool) assert(code.endsWith('\n'+view.tool),view.tool)
    return view
  }
  const c=await f.client()
  const guided=await check(c,true,true)
  assert.match(guided.tool,/^- example: /m)
  assert.match(guided.tool,/A refusal covers one call, not the task/)
  // The command it names runs as written, from any folder.
  const command=/run & "(.+?)" "(.+?)" --help in PowerShell/.exec(guided.tool)!
  assert.match(execFileSync(command[1]!,[command[2]!,'--help'],{cwd:f.root,encoding:'utf8'}),/mcp add --name/)
  await c.sync({harness:'off'})
  const plain=await check(c,true,false)
  assert.equal(plain.instructions,'')
  assert.match(plain.tool,/^- example: /m)
  assert(guided.tool.length>plain.tool.length)
  // Without a policy a connection gets no index of skills and servers.
  const manual=await f.connect([])
  const own=await check({key:hash(manual.connection).slice(0,12),rpc:manual.rpc},false,true)
  assert.doesNotMatch(own.tool,/switched on/)
  assert.equal((await clientView('inspect',{action:'sent',key:'aaaaaaaaaaaa'})).status,'inactive')
  assert.equal((await clientView('apply',{action:'sent',key:c.key})).status,'invalid')
})

// Normal management/storage validation refuses these values. At the internal
// catalog boundary an unreadable group must still not hide the other one.
test('unreadable exclusions in one sync group keep the other group available',async t=>{
  await setup(t)
  const unreadable=42 as unknown as string[]
  const skills=await catalogIndex({...defaultSync(),mcpMode:'custom',excludeMcp:unreadable})
  assert.match(skills,/^- example: /m)
  assert.doesNotMatch(skills,/MCP servers the owner switched on/)
  const servers=await catalogIndex({...defaultSync(),skillMode:'custom',excludeSkills:unreadable})
  assert.match(servers,/MCP servers the owner switched on/)
  assert.match(servers,/\blimited\b/)
  assert.match(servers,/\ball\b/)
  assert.doesNotMatch(servers,/^- example: /m)
})

const read='return await tools.mcp__limited__read_text({op:"read",input:{label:"demo"}})'
test('global skills, selected MCP tools and all-tools servers work without per-connection registration',async t=>{
  const f=await setup(t)
  const c=await f.client()
  const names=await c.names()
  assert(names.includes('mcp__skills__example'))
  assert(names.includes('mcp__limited__read_text'))
  assert(!names.includes('mcp__limited__hidden'))
  assert(names.includes('mcp__all__list_tools'))
  assert(!existsSync(join(f.root,'events.txt')))
  const doc=await c.run('return await tools.mcp__skills__example({op:"doc",input:{}})')
  assert.equal(doc.value.text,'Instructions for example')
  assert(!existsSync(join(f.root,'events.txt')))
  const info=await c.run('return await tools.mcp__limited__list_tools({op:"list",input:{}})')
  assert.deepEqual(info.value.map((t:any)=>t.name),['read-text'])
  assert.equal((await c.run(read)).value,'value\ndemo')
  assert.equal((await c.run('return await tools.mcp__all__call_tool({op:"call",input:{name:"structured",arguments:{label:"all"}}})')).value.result,'all')
  assert.equal((await c.run('return await tools.mcp__all__call_tool({op:"bad",input:{name:"structured",arguments:{}}})')).error.code,'invalid')
  // The log names what was called, not the digest of its program, and never the input.
  const log=join(f.home,'agents'), folder=(path:string)=>join(path,readdirSync(path)[0]!)
  const rows=readFileSync(join(folder(folder(log)),'log.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(r=>r.tool==='pc_exec')
  assert(!rows.some(r=>r.program))
  assert.deepEqual(rows.map(r=>r.catalog),['skills/example','limited/list_tools','limited/read-text','all/call_tool','all/call_tool'])
  assert.doesNotMatch(JSON.stringify(rows),/demo|structured/)
})

test('live discovery helper does not hide the server when a selected tool has an equivalent name',async t=>{
  const f=await setup(t)
  const wrapper=join(f.root,'alias-server.mjs')
  writeFileSync(wrapper,'process.argv.push("synthetic-stdio","list-alias");await import('+
    JSON.stringify(new URL('../mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  const allowed=['list-tools','ilsonListTools','read-text']
  assert.equal((await localMcp('save',{name:'aliases',config:{command:process.execPath,args:[wrapper],
    cwd:f.root,enabled_tools:allowed}})).status,'ok')
  const c=await f.client()
  const found=await c.run('return await findTools({namespace:"aliases",limit:10})')
  assert.equal(found.length,4)
  assert(!existsSync(join(f.root,'events.txt')))
  const list=await c.run('return await tools.mcp__aliases__ilson_ilson_list_tools({op:"list",input:{}})')
  assert.deepEqual(list.value.map((e:any)=>e.name),allowed)
  const real=await c.run('return await tools.mcp__aliases__list_tools({op:"real",input:{label:"demo"}})')
  assert.equal(real.value,'value\ndemo')
  assert(readFileSync(join(f.root,'events.txt'),'utf8').includes('call list-tools'))
})

test('a collision between selected tools neither hides distinct tools nor widens an empty selection',async t=>{
  const f=await setup(t)
  const wrapper=join(f.root,'colliding.mjs')
  writeFileSync(wrapper,'process.argv.push("synthetic-stdio","colliding-tools");await import('+
    JSON.stringify(new URL('../mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  for (const [name,selected] of [['mixed',['read-text','read_text','other']],['unusable',['read-text','read_text']]] as const) {
    assert.equal((await localMcp('save',{name,config:{command:process.execPath,args:[wrapper],
      cwd:f.root,enabled_tools:selected}})).status,'ok')
  }
  const c=await f.client()
  const names=await c.names()
  assert.deepEqual(names.filter(n=>n.startsWith('mcp__mixed__')).sort(),['mcp__mixed__list_tools','mcp__mixed__other'])
  assert(!names.some(n=>n.startsWith('mcp__unusable__')))
  const header=(await c.rpc('tools/list',{})).tools.find((x:any)=>x.name==='pc_code').description
  assert.doesNotMatch(header,/\bunusable\b/)
  assert(!existsSync(join(f.root,'events.txt')))
  const rows=await c.run('return (await tools.mcp__mixed__list_tools({op:"list",input:{}})).value')
  assert.deepEqual(rows.map((r:any)=>r.name),['other'])
  const actual=await c.run('return await tools.mcp__mixed__other({op:"other",input:{label:"ok"}})')
  assert.equal(actual.value,'value\nok')
})

test('a sparse live catalog that fit on the wire can still be read from a reusable bridge',async t=>{
  const f=await setup(t)
  const wrapper=join(f.root,'sparse.mjs')
  writeFileSync(wrapper,'process.argv.push("synthetic-stdio","sparse");await import('+
    JSON.stringify(new URL('../mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  assert.equal((await localMcp('save',{name:'sparse',config:{command:process.execPath,args:[wrapper],cwd:f.root,reuse:true}})).status,'ok')
  const c=await f.client()
  const result=await c.run('const r=await tools.mcp__sparse__list_tools({op:"many",input:{}});'+
    'return r.error ?? [r.value.length,r.value[0].name,r.value[15999].name]')
  assert.deepEqual(result,[16000,'probe-0','probe-15999'])
  const events=readFileSync(join(f.root,'events.txt'),'utf8').trim().split('\n')
  assert.equal(events.filter(s=>s==='list').length,40)
  assert(!events.some(s=>s.startsWith('call ')))
})

test('wrong arguments for the live list and call helpers do not start the server or call a tool',async t=>{
  const f=await setup(t)
  const c=await f.client()
  const cases=[
    ['list_tools',{query:'read-text'}],
    ['call_tool',{name:'read-text',arguments:{label:'demo'},query:'read-text'}],
  ] as const
  for (const [name,input] of cases) {
    const result=await c.run('return await tools.mcp__all__'+name+'('+JSON.stringify({op:name,input})+')')
    assert.equal(result.error?.code,'invalid')
    assert.match(result.error.message,/was not called/)
    assert(!existsSync(join(f.root,'events.txt')))
  }
})

test('unusable or ambiguous skill names leave other skills discoverable and callable',async t=>{
  const f=await setup(t)
  f.install('tax-form')
  f.install('tax_form')
  f.install('정산')
  for (const name of ['nvoice','İnvoice','2d']) f.install(name)
  const c=await f.client()
  const names=(await c.names()).filter(n=>n.startsWith('mcp__skills__')).sort()
  const korean=names[2]!
  assert.match(korean,/^mcp__skills__n[0-9a-f]{8}$/)
  assert.deepEqual(names,['mcp__skills__2d','mcp__skills__example',korean,'mcp__skills__nvoice',names[4]])
  assert.match(names[4]!,/^mcp__skills__nvoice_[0-9a-f]{8}$/)
  assert.equal((await c.run('return await tools.'+korean+'({op:"korean",input:{}})')).value.text,'Instructions for 정산')
  assert.equal((await c.run('return await tools.mcp__skills__2d({op:"numeric",input:{}})')).value.text,'Instructions for 2d')
  const lines=(await c.rpc('tools/list',{})).tools.find((tool:any)=>tool.name==='pc_code').description
  assert.match(lines,/\n- example:/)
  assert(lines.includes('\n- '+korean.slice(13)+': 정산: '),lines)
  assert.doesNotMatch(lines,/\n- (?:tax_form|__):/)
  const read=await c.run('return await tools.mcp__skills__example({op:"read",input:{}})')
  assert.equal(read.value.text,'Instructions for example')
  await c.sync({skillMode:'custom',excludeSkills:['tax_form']})
  const tax=await c.run('return await tools.mcp__skills__tax_form({op:"tax",input:{}})')
  assert.equal(tax.value.text,'Instructions for tax-form')
})

test('new and running connections follow global toggles, exceptions and reset without restarts',async t=>{
  const f=await setup(t)
  const a=await f.client(),b=await f.client()
  const skill='mcp__skills__example',tool='mcp__limited__read_text'
  assert((await a.names()).includes(skill))
  await a.sync({skillMode:'custom',excludeSkills:['example'],mcpMode:'custom',excludeMcp:['limited'],harness:'off'})
  assert.equal(a.action('inspect',{action:'details'}).syncCustom,true)
  let names=await a.names()
  assert(!names.includes(skill)&&!names.includes(tool)&&names.includes('mcp__all__list_tools'))
  assert((await b.names()).includes(skill))
  assert((await b.names()).includes(tool))
  f.install('new')
  assert((await a.names()).includes('mcp__skills__new'))
  await a.sync({})
  assert((await a.names()).includes(skill))
  assert.equal(a.action('inspect',{action:'details'}).syncCustom,false)
  async function toggle(enabled:boolean){
    for (const [service,name] of [[localSkills,'example'],[localMcp,'limited']] as const) {
      const result=await service('list',{})
      const {revision}=(result.items as any[]).find(i=>i.name===name)
      assert.equal((await service('toggle',{name,revision,enabled})).status,'ok')
    }
  }
  await toggle(false)
  for (const c of [a,b]) {
    names=await c.names()
    assert(!names.includes(skill)&&!names.includes(tool))
  }
  await b.sync({skillMode:'off',mcpMode:'off'})
  await toggle(true)
  names=await a.names()
  assert(names.includes(skill)&&names.includes(tool))
  assert(!(await b.names()).some(n=>n.startsWith('mcp__')))
})

test('disabling a server blocks even an already discovered tool before launch',async t=>{
  const f=await setup(t)
  const c=await f.client()
  const flag=join(f.project,'starting')
  const running=c.run('await tools.pc_write({op:"flag",path:"starting",content:"yes",mode:"create"});'+
    'for(let i=0;i<40;i++){if((await tools.pc_read({path:"continue"})).text==="yes") break;await sleep(100)};'+read)
  await until(()=>existsSync(flag))
  const {items}=await localMcp('list')
  const {revision}=(items as any[]).find(i=>i.name==='limited')
  assert.equal((await localMcp('toggle',{name:'limited',revision,enabled:false})).status,'ok')
  writeFileSync(join(f.project,'continue'),'yes')
  assert.equal((await running).error.code,'denied')
  assert(!existsSync(join(f.root,'events.txt')))
})

test('a server sees the owner\'s user folder only when the owner chose so',async t=>{
  const f=await setup(t)
  const script=join(f.root,'home.mjs')
  writeFileSync(script,'process.argv.push("synthetic-stdio","home");await import('+
    JSON.stringify(new URL('../mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  const server={command:process.execPath,args:[script],cwd:f.root,enabled_tools:['read-text']}
  assert.equal((await localMcp('save',{name:'apart',config:server})).status,'ok')
  assert.equal((await localMcp('save',{name:'shared',config:{...server,isolated_home:false}})).status,'ok')
  const c=await f.client()
  const folders=async (name:string)=>JSON.parse((await c.run(`return await tools.mcp__${name}__read_text({op:"${name}",input:{label:"x"}})`)).value)
  const apart=await folders('apart')
  assert.equal(new Set(apart).size,1)
  assert(apart[0].startsWith(join(f.home,'agents')))
  assert.deepEqual((await folders('shared')).slice(1,5),['USERPROFILE','APPDATA','LOCALAPPDATA','TEMP'].map(k=>process.env[k]??null))
})

test('the tool list names the skills that are on, one short line each, and only where a script may read them',async t=>{
  const f=await setup(t)
  const c=await f.client()
  const lines=async (client:typeof c)=>{
    const {tools}=await client.rpc('tools/list',{})
    assert(tools.every((x:any)=>x.name==='pc_code' || !/skills__/.test(x.description)))
    const [,text='']=tools.find((x:any)=>x.name==='pc_code').description.split('\nSkills the owner switched on')
    return text.split('\n- ').slice(1) as string[]
  }
  const skill=(name:string,description:string)=>{
    f.install(name)
    writeFileSync(join(f.home,'skills',name,'SKILL.md'),'---\ndescription: '+description+'\n---\nText')
  }
  assert.deepEqual(await lines(c),['example: Read example instructions.'])
  skill('two-words','Prepare invoices, see C:\\private\\folder. Second sentence.')
  assert.deepEqual(await lines(c),['example: Read example instructions.','two_words: Prepare invoices, see <path>'])
  // The name in the line is the one a script calls.
  assert.match((await c.run('return await tools.mcp__skills__two_words({op:"two",input:{}})')).value.text,/\nText$/)
  await c.sync({skillMode:'custom',excludeSkills:['example']})
  assert.deepEqual((await lines(c)).map(l=>l.split(':')[0]),['two_words'])
  await c.sync({skillMode:'off'})
  assert.deepEqual(await lines(c),[])
  assert.deepEqual(await lines(await f.client('workspace-write')),[])
  await c.sync({})
  for (let i=0;i<60;i++) skill('extra-'+i,'What this one is for, in a sentence that is much too long to be shown sixty times in a tool description.')
  const many=await lines(c)
  assert(many.join('').length<1600)
  assert.match(many.at(-1)!,/^\d+ more: await findTools\(\{namespace:"skills",limit:20\}\)$/)
  assert.equal(many.length-1+parseInt(many.at(-1)!),62)
})

test('a worker whose client has an older tool list hears once what the owner changed since',async t=>{
  const f=await setup(t)
  const c=await f.client()
  const news=async (windowId:string|undefined,name='pc_job',args:object={})=>{
    // Settings are read again at most once a second.
    await new Promise(r=>setTimeout(r,1100))
    const reply=await c.rpc('tools/call',{name,arguments:args,_meta:windowId===undefined?{}:{'openai/session':'chat',windowId}})
    assert(!reply.isError,reply.content[0].text)
    return JSON.parse(reply.content[0].text).settingsChanged as string|undefined
  }
  await c.sync({mcpMode:'off'})
  assert.equal(await news('a:0'),undefined,'nothing is known of a client that has not read its tools')
  await c.rpc('tools/list',{})
  assert.equal(await news('a:0'),undefined)
  await c.sync({})
  const text=await news('a:0')
  assert.match(text!,/switched on for this PC: limited, all\. /)
  assert.match(text!,/^- example: /m)
  assert.equal(await news('a:1'),undefined,'once for each worker, also after its context was shortened')
  assert.equal(await news('b:0'),text)
  assert.equal(await news(undefined),undefined,'a caller that cannot be told apart would hear it with every result')
  // Back to what the list says: only who heard otherwise is told.
  await c.sync({mcpMode:'off'})
  assert.doesNotMatch((await news('a:0'))!,/limited/)
  assert.equal(await news('c:0'),undefined)
  // The harness is one of these settings, and a refreshed list ends it.
  await c.sync({harness:'off'})
  assert.doesNotMatch((await news('c:0'))!,/AGENTS\.md/)
  await c.rpc('tools/list',{})
  assert.equal(await news('d:0'),undefined)
})

test('the tool list names the MCP servers that are on, and how to see their tools',async t=>{
  const f=await setup(t)
  const c=await f.client()
  const servers=async (client:typeof c)=>/\nMCP servers the owner switched on for this PC: ([^.]*)\. .*(await findTools\(.*?\))/
    .exec((await client.rpc('tools/list',{})).tools.find((x:any)=>x.name==='pc_code').description)?.slice(1)
  assert.deepEqual(await servers(c),['limited, all','await findTools({namespace:"limited",limit:20})'])
  // The call in the line is one a script can make.
  const found=await c.run('return '+(await servers(c))![1])
  assert.match(JSON.stringify(found),/mcp__limited__read_text/)
  await c.sync({mcpMode:'custom',excludeMcp:['limited']})
  assert.equal((await servers(c))![0],'all')
  await c.sync({mcpMode:'off'})
  assert.equal(await servers(c),undefined)
  assert.equal(await servers(await f.client('workspace-write')),undefined)
  assert(!existsSync(join(f.root,'events.txt')),'no server was started for it')
})

test('manual grants remain explicit and do not inherit the global policy tools',async t=>{
  const f=await setup(t)
  const c=await f.connect()
  const a=await c.add('manual')
  const names=await a.ok('pc_code',{script:'return ALL_TOOLS.map(t=>t.name)'})
  assert(!names.value.some((n:string)=>n.startsWith('mcp__')))
  assert.doesNotMatch(JSON.stringify((await c.rpc('tools/list',{})).tools),/(Skills|MCP servers) the owner switched on/)
})

test('workspace policy still requires one-shot command approval before a synced server starts',async t=>{
  const f=await setup(t)
  const c=await f.client('workspace-write')
  assert.equal((await c.run(read)).error.code,'denied')
  assert(!existsSync(join(f.root,'events.txt')))
  const [request]=c.action('inspect',{action:'approvals'}).items
  assert.equal(request.reason,'command')
  assert.equal(c.action('apply',{action:'decide',id:request.id,allow:true}).status,'ok')
  assert.equal((await c.run(read)).value,'value\ndemo')
})

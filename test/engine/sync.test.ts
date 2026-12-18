import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { manageSync } from '../../src/sync-management.ts'
import { defaultSync } from '../../src/sync-store.ts'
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
      projects:[{path:f.project,trusted:false}]}}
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
    return {action,sync,run,names}
  }
  return {...f,install,client}
}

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

test('manual grants remain explicit and do not inherit the global policy tools',async t=>{
  const f=await setup(t)
  const c=await f.connect()
  const a=await c.add('manual')
  const names=await a.ok('pc_code',{script:'return ALL_TOOLS.map(t=>t.name)'})
  assert(!names.value.some((n:string)=>n.startsWith('mcp__')))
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

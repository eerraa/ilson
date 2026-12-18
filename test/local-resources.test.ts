import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { runSetup } from '../src/setup.ts'
import { startWebManager } from '../src/web-manager.ts'

async function fixture(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'ilson-local-suite-'))
  const previous = process.env.ILSON_HOME
  const home = process.env.ILSON_HOME = join(dir,'home')
  t.after(()=>{
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  const session = await startWebManager(60000, undefined,{port:0})
  t.after(async()=>{session.close(); await session.closed})
  const {origin,hash} = new URL(session.url)
  async function post(op:string,step:string,input:object = {}) {
    return fetch(origin+'/api',{method:'POST',headers:{origin,connection:'close',
      'content-type':'application/json',authorization:'Bearer '+hash.slice(1)},body:JSON.stringify({op,step,input})})
  }
  async function call(op:string,step:string,input:object = {}) {
    const res = await post(op,step,input)
    assert.equal(res.status,200,op+' '+step)
    return (await res.json() as {value:any}).value
  }
  async function cli(...args:string[]) {
    const {text} = await runSetup(args)
    return JSON.parse(text)
  }
  return {dir,home,post,call,cli}
}

test('individual editable skills, updates and removal never alter approved copies',async t=>{
  const {dir,home,call,post,cli} = await fixture(t)
  const info = await call('local','info')
  assert.equal(info.skills,0)
  assert.equal(info.mcp,0)
  assert.equal(info.dataDir,home)
  assert.equal(info.skillsDir,join(home,'skills'))
  assert.equal(info.mcpFile,join(home,'mcp.json'))
  assert.equal((await post('local','open',{target:'program',path:dir})).status,400)
  assert.equal((await post('mcp','source',{})).status,400)
  assert.equal((await post('skills','migrate',{})).status,400)
  const root = join(dir,'original')
  for (const name of ['one','two']) {
    mkdirSync(join(root,name),{recursive:true})
    writeFileSync(join(root,name,'SKILL.md'),'First '+name)
  }
  const install = async (path:string,selected:string[],replace?:Record<string,string>)=>{
    const input = {label:'notes',key:null,source:{root:path,namespace:'notes'},selected}
    const plan = await call('wizard','skills-review',input)
    assert.equal(plan.status,'ok')
    return call('library','install',{ticket:plan.ticket,replace})
  }
  const old = await install(root,['one','two'])
  assert.deepEqual(old.local.added.sort(),['one','two'])
  assert.equal((await call('local','info')).skills,2)
  const [one] = (await cli('skills','installed')).items.filter((i:any)=>i.name==='one')
  assert.equal(one.origin,root)
  writeFileSync(join(root,'one','SKILL.md'),'from upstream')
  const compare = await cli('skills','compare','--name','one','--revision',one.revision)
  assert.equal(compare.same,false)
  const update = await install(root,['one'],{one:one.revision})
  assert.deepEqual(update.local.added,['one'])
  const editable = join(home,'skills','one','SKILL.md')
  assert.equal(readFileSync(editable,'utf8'),'from upstream')
  const pinned = JSON.parse(readFileSync(old.file,'utf8')).bundles[0].root
  assert.equal(readFileSync(join(pinned,'one','SKILL.md'),'utf8'),'First one')
  writeFileSync(editable,'reviewed local edit')
  const saved = await install(info.skillsDir,['one'])
  assert.equal(saved.status,'ok')
  assert.equal(saved.count,1)
  assert.equal((await call('skills','remove',{name:'one',revision:one.revision})).status,'stale')
  const current = (await call('skills','list')).items.find((i:any)=>i.name==='one')
  assert.equal(current.changed,true)
  assert.equal((await cli('skills','remove','--name','one','--revision',current.revision)).status,'ok')
  assert.equal((await cli('local','migrate')).status,'ok')
  assert.equal(existsSync(editable),false)
  assert.equal((await call('local','info')).skills,1)
  assert.equal(readFileSync(join(root,'one','SKILL.md'),'utf8'),'from upstream')
})

test('CLI and manager share one MCP definition, pinned discovery and tool policy',async t=>{
  const {dir,home,call,cli} = await fixture(t)
  const script = join(dir,'example.mjs')
  writeFileSync(script,'process.argv.push("synthetic-stdio","ok");await import('+
    JSON.stringify(new URL('./mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  const events = join(dir,'events.txt')
  const added = await cli('mcp','add','--name','local','--command','node "'+script+'"')
  assert.equal(added.status,'ok')
  assert.equal((await call('local','info')).mcp,1)
  assert.ok(existsSync(join(home,'mcp.json')))
  const ref = {name:'local',revision:added.revision}
  const {config} = await call('mcp','get',ref)
  const edit = await call('mcp','save',{...ref,config:{...config,enabled_tools:['read-text']}})
  assert.equal(edit.status,'ok')
  const args = ['--name','local','--revision',edit.revision]
  assert.equal((await cli('mcp','test',...args)).status,'execute-required')
  assert.equal(existsSync(events),false)
  assert.equal((await cli('mcp','test',...args,'--execute')).status,'ok')
  const discovery = await cli('mcp','discover',...args,'--execute')
  assert.deepEqual(discovery.tools.map((t:any)=>t.name),['read-text'])
  const base = {key:null,label:'local',source:{localName:'local',revision:edit.revision}}
  const {tools} = await call('wizard','discover',base)
  assert.deepEqual(tools.map((t:any)=>t.name),['read-text'])
  assert.equal((await call('wizard','review',{...base,tools,selected:['hidden']})).status,'invalid-list')
  const review = await call('wizard','review',{...base,tools,selected:['read-text']})
  const result = await call('library','install',{ticket:review.ticket})
  assert.equal(result.status,'ok')
  assert.equal((await cli('mcp','disable',...args)).status,'ok')
  assert.equal((await call('wizard','review',{...base,tools,selected:['read-text']})).status,'source-changed')
  const [item] = (await cli('mcp','list')).items
  assert.equal(item.enabled,false)
  assert.equal((await call('mcp','remove',{name:item.name,revision:item.revision})).status,'ok')
  assert.deepEqual((await cli('mcp','list')).items,[])
  assert.equal((await cli('library','list')).items[0].file,result.file)
  assert.doesNotMatch(readFileSync(events,'utf8'),/call /)
})

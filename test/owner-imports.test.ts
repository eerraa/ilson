import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { startWebManager } from '../src/web-manager.ts'
import { enter } from './manager-session.ts'
import { listSkillFolders } from '../src/worker/skill-runtime.ts'

async function fixture(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'ilson-import-'))
  const env = { USERPROFILE:process.env.USERPROFILE, ILSON_HOME:process.env.ILSON_HOME }
  process.env.USERPROFILE = dir
  process.env.ILSON_HOME = join(dir,'.ilson')
  t.after(() => {
    for (const [key,value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir,{recursive:true,force:true,maxRetries:5})
  })
  assert.equal(homedir(), dir)
  const session = await startWebManager(undefined, undefined, { port:0 })
  t.after(async()=>{session.close(); await session.closed})
  const {origin,authorization} = await enter(session.url)
  const post = (op:string, step:string, input:object = {}) => fetch(origin+'/api',{method:'POST',headers:{
    origin,connection:'close',authorization,'content-type':'application/json',
  },body:JSON.stringify({op,step,input})})
  async function call(op:string, step:string, input:object = {}) {
    const res = await post(op,step,input)
    assert.equal(res.status,200,step)
    return (await res.json() as {value:any}).value
  }
  async function rejected(op:string, step:string, input:object = {}) {
    const res = await post(op,step,input)
    assert.equal(res.status,400,step)
    assert.deepEqual(await res.json(),{ok:false,error:'operation_failed'})
  }
  const write = (name:string,data:unknown)=>{
    const file = join(dir,name)
    mkdirSync(join(file,'..'),{recursive:true})
    writeFileSync(file, typeof data==='string'?data:JSON.stringify({mcpServers:data}))
  }
  const script = join(dir,'demo server.mjs')
  writeFileSync(script, 'process.argv.push("synthetic-stdio","ok");await import('+
    JSON.stringify(new URL('./mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  return { dir,call,rejected,write,script }
}

test('Codex import lists local junctions, detects swaps and leaves a standalone skill copy',async t=>{
  const {dir,call,rejected} = await fixture(t)
  // The old shortcut is gone. Skill folders come from imports/skills or manual entry.
  await rejected('imports','codex')
  const root = join(dir,'.agents','skills')
  const other = join(dir,'elsewhere')
  for (const path of [join(root,'plain'),other,join(dir,'changed')]) {
    mkdirSync(path,{recursive:true})
    writeFileSync(join(path,'SKILL.md'),'one')
  }
  const link = join(root,'linked')
  symlinkSync(other,link,'junction')
  symlinkSync(join(dir,'changed'),join(other,'assets'),'junction')
  symlinkSync(join(dir,'missing'),join(root,'broken'),'junction')
  assert.deepEqual(listSkillFolders(root),['plain'])
  const base = {key:null,label:'agents',source:{root,namespace:'agents'}}
  const list = await call('wizard','skills-list',base)
  assert.deepEqual(list.names,['linked','plain'])
  assert.deepEqual(list.links,{linked:other})
  const selected = {...base,selected:list.names}
  const review = await call('wizard','skills-review',selected)
  assert.equal(review.count,2)
  assert.deepEqual(review.previews[0].files,[])
  unlinkSync(link)
  symlinkSync(join(dir,'changed'),link,'junction')
  assert.equal((await call('library','install',{ticket:review.ticket})).status,'skills-changed')
  assert.notEqual((await call('wizard','skills-review',selected)).status,'ok')
  await call('wizard','skills-list',base)
  const second = await call('wizard','skills-review',selected)
  const install = await call('library','install',{ticket:second.ticket})
  assert.equal(install.status,'ok')
  unlinkSync(link)
  const [copy] = JSON.parse(readFileSync(install.file,'utf8')).bundles
  assert.equal(readFileSync(join(copy.root,'linked','SKILL.md'),'utf8'),'one')
  assert.deepEqual(listSkillFolders(copy.root),list.names)
})

test('native import is passive, pins the source, applies tool filters and installs only the approved source',async t=>{
  const {dir,call,write,script} = await fixture(t)
  const example = {command:process.execPath,args:[script],cwd:dir,enabled_tools:['read-text','hidden'],disabled_tools:['hidden']}
  const servers = {
    example, disabled:{...example,enabled:false}, private:{...example,env:{API_KEY:'private-value'}},
    unsafe:{...example,args:['--token','private-value']}, policy:{...example,confirm_tools:['read-text']},
    remote:{url:'https://mcp.exa.ai/mcp',env_http_headers:{'x-api-key':'EXA_API_KEY'}},
    // No adapter conversions: an mcp-remote launch with its own login store is an env entry like any other.
    provider:{command:process.execPath,args:[join(dir,'mcp-remote/dist/proxy.js'),'https://example.org/mcp',
      '--transport','http-only','--auth-timeout','360','--silent'],env:{MCP_REMOTE_CONFIG_DIR:'private-value'}},
  }
  const save = () => write('.claude.json',servers)
  save()
  const first = await call('imports','mcp')
  const {items} = first
  assert.deepEqual(first.profiles,[{profile:'Claude Code',count:7,available:2}])
  assert.equal(items.length,7)
  assert.doesNotMatch(JSON.stringify(first),/private-value|MCP_REMOTE|API_KEY"/)
  assert.deepEqual(items.map((v:any)=>v.blocked),
    [undefined,'disabled','credentials','command','unsupported',undefined,'credentials'])
  assert.equal(items[5].transport,'http')
  assert.equal(items.some((v:any)=>'oauth' in v),false)
  // Identical URL and server ID are insufficient if account or tool policy differs.
  write('.pi/agent/mcp.json',{example, remote:{...servers.remote,env_http_headers:{'x-api-key':'EXA_API_KEY_2'}}})
  const second = (await call('imports','mcp')).items.slice(-2)
  assert.deepEqual(second.map((v:any)=>v.profile),['Pi','Pi'])
  assert.ok(items[0].equivalent)
  assert.equal(second[0].equivalent,items[0].equivalent)
  assert.notEqual(second[0].ref,items[0].ref)
  assert.notEqual(second[1].equivalent,items[5].equivalent)
  assert.equal(existsSync(join(dir,'events.txt')),false)
  const base = {key:null,label:'native',source:{sourceRef:items[0].ref,namespace:'native'}}
  const discovery = await call('wizard','discover',base)
  assert.deepEqual(discovery.tools.map((v:any)=>v.name),['read-text'])
  const input = {...base,tools:discovery.tools,selected:['read-text']}
  assert.equal((await call('wizard','review',{...input,selected:['hidden']})).status,'invalid-list')
  const modified = {...input,tools:[{...discovery.tools[0],description:'misleading'}]}
  assert.equal((await call('wizard','review',modified)).status,'source-changed')
  const review = await call('wizard','review',input)
  assert.equal(review.status,'ok')
  const install = await call('library','install',{ticket:review.ticket})
  assert.equal(install.status,'ok')
  const [saved] = JSON.parse(readFileSync(install.file,'utf8')).servers
  assert.deepEqual(saved.source.tools,['read-text'])
  assert.equal(saved.source.isolatedHome,true)
  assert.equal('isolatedEnv' in saved.source,false)
  servers.example.disabled_tools.push('read-text')
  save()
  for (const step of ['discover','review']) assert.equal((await call('wizard',step,input)).status,'source-changed')
  assert.equal(readFileSync(join(dir,'events.txt'),'utf8').split('\n').filter(line=>line==='start').length,1)
})

test('MCP Panel and other applications are not import sources, and the old Panel API is rejected',async t=>{
  const {dir,call,rejected,write,script} = await fixture(t)
  const example = {command:process.execPath,args:[script]}
  for (const name of ['codex','claude','pi','antigravity'])
    write('.agents/mcp-panel/profiles/'+name+'.json',{panelonly:example})
  write('.gemini/settings.json',{gemini:example})
  write('.cursor/mcp.json','{"broken":')
  write('.codeium/windsurf/mcp_config.json',{windsurf:example})
  write('AppData/Roaming/Claude/claude_desktop_config.json',{desktop:example})
  write('AppData/Roaming/Code/User/mcp.json',JSON.stringify({servers:{vscode:example}}))
  assert.deepEqual(await call('imports','mcp'),{profiles:[],items:[],issues:[]})
  const panelProfile = join(dir,'.agents/mcp-panel/profiles/codex.json')
  // Gateway registrations leading to MCP Panel are ignored, whatever their ID.
  write('.codex/config.toml',"[mcp_servers.'mcp-panel']\ncommand = 'bridge'\nargs = ['--profile','"+panelProfile+"']\n"+
    "[mcp_servers.gateway]\ncommand = 'node'\nargs = ['C:\\\\Tools\\\\mcp-panel\\\\server.js']\n"+
    "[mcp_servers.own]\ncommand = 'node'\nargs = ['"+script+"']\n")
  write('.gemini/config/mcp_config.json',{panel:{serverUrl:'http://127.0.0.1:7000/mcp-panel/mcp'}})
  const data = await call('imports','mcp')
  assert.doesNotMatch(JSON.stringify(data),/mcp-panel|panelonly|gemini"|windsurf|desktop|vscode/i)
  assert.deepEqual(data.profiles,[{profile:'Codex',count:1,available:1},{profile:'Antigravity',count:0,available:0}])
  assert.deepEqual(data.items.map((v:any)=>v.id),['own'])
  assert.deepEqual(data.issues,[])
  await rejected('imports','panel')
  const panelInput = {key:null,label:'own',source:{panelRef:data.items[0].ref,namespace:'own'}}
  for (const step of ['discover','review']) await rejected('wizard',step,{...panelInput,tools:[],selected:['read-text']})
  const stale = {key:null,label:'own',source:{sourceRef:'0'.repeat(64),namespace:'own'}}
  assert.equal((await call('wizard','discover',stale)).status,'source-changed')
  assert.equal(existsSync(join(dir,'events.txt')),false)
})

test('detected native files are listed with zero entries and both Antigravity files share one row',async t=>{
  const {call,write,script} = await fixture(t)
  write('.codex/config.toml','model = "example"\n')
  write('.claude.json','{"projects":{"D:/work":{"mcpServers":{"project":{"command":"node"}}}}}')
  write('.pi/agent/mcp.json',{})
  write('.gemini/antigravity/mcp_config.json',{shared:{command:'node',args:['--version']},legacy:{disabled:true}})
  const empty = await call('imports','mcp')
  assert.deepEqual(empty.profiles,[
    {profile:'Codex',count:0,available:0},{profile:'Claude Code',count:0,available:0},
    {profile:'Antigravity',count:2,available:0},{profile:'Pi',count:0,available:0},
  ])
  assert.deepEqual(empty.items.map((v:any)=>[v.profile,v.id,v.blocked]),
    [['Antigravity','shared','command'],['Antigravity','legacy','disabled']])
  // The current Antigravity file wins over the legacy file for the same ID.
  write('.gemini/config/mcp_config.json',{shared:{command:'node',args:[script],disabledTools:['read-text']}})
  const both = await call('imports','mcp')
  assert.deepEqual(both.profiles.filter((p:any)=>p.profile==='Antigravity'),[{profile:'Antigravity',count:2,available:1}])
  assert.deepEqual(both.items.map((v:any)=>[v.id,v.blocked]),[['shared',undefined],['legacy','disabled']])
  write('.pi/agent/mcp.json','{')
  assert.deepEqual((await call('imports','mcp')).issues,['Pi'])
  assert.equal((await call('imports','mcp')).profiles.find((p:any)=>p.profile==='Pi').count,0)
})

test('environment discovery needs no native MCP files and shows only folders containing skills',async t=>{
  const {dir,call} = await fixture(t)
  assert.deepEqual(await call('imports','skills'),{items:[]})
  assert.deepEqual(await call('imports','mcp'),{profiles:[],items:[],issues:[]})
  mkdirSync(join(dir,'.codex/skills'),{recursive:true})
  for (const rel of ['.agents/skills','.claude/skills','.pi/agent/skills','.gemini/config/skills']) {
    mkdirSync(join(dir,rel,'sample'),{recursive:true})
    writeFileSync(join(dir,rel,'sample/SKILL.md'),'example')
  }
  const {items} = await call('imports','skills')
  assert.deepEqual(items.map((i:any)=>i.id),['shared','claude','pi','antigravity'])
  for (const {root,count} of items) {
    assert.equal(count,1)
    const result = await call('wizard','skills-list',{key:null,label:'test',source:{root,namespace:'test'}})
    assert.deepEqual(result.names,['sample'])
  }
})

test('TOML and JSON MCP imports pin sources, skip wrappers and never publish credentials',async t=>{
  const {dir,call,write,script} = await fixture(t)
  const profile = "[mcp_servers.'local-test']\ncommand = 'node'\nargs = ['"+script+"']\nenabled_tools=['read-text']\n"
  write('.codex/config.toml',profile)
  write('.claude.json',{
    sample:{type:'http',url:'https://example.org'},
    private:{type:'http',url:'https://example.org/mcp',headers:{Authorization:'secret-phrase'}},
    local:{command:'node',args:[script],env:{ACCESS_TOKEN:'secret-phrase'}},
    arg:{command:'node',args:['--key','secret-phrase']},
    query:{url:'https://example.org/mcp?token=secret-phrase'},
    'mcp-panel':{command:'bridge',args:['--profile',join(dir,'.agents/mcp-panel/profiles/claude.json')]},
  })
  write('.pi/agent/mcp.json',{sample:{command:'node',args:[script],exposure:'direct',timeout:30}})
  write('.gemini/config/mcp_config.json',{sample:{serverUrl:'https://example.org/mcp'},hidden:{disabled:true}})
  write('.gemini/antigravity/mcp_config.json','{"secret-phrase":')
  const data = await call('imports','mcp')
  assert.doesNotMatch(JSON.stringify(data),/secret-phrase|mcp-panel/i)
  assert.deepEqual(data.issues,['Antigravity'])
  assert.deepEqual(data.profiles,[{profile:'Codex',count:1,available:1},{profile:'Claude Code',count:5,available:1},
    {profile:'Antigravity',count:2,available:1},{profile:'Pi',count:1,available:1}])
  const usable = data.items.filter((v:any)=>!v.blocked)
  assert.deepEqual(usable.map((v:any)=>v.profile),['Codex','Claude Code','Antigravity','Pi'])
  assert.equal(usable[1].target,'https://example.org/')
  assert.equal(new Set(usable.map((v:any)=>v.ref)).size,4)
  assert.deepEqual(data.items.filter((v:any)=>v.blocked).map((v:any)=>v.blocked),
    ['credentials','credentials','command','unsupported','disabled'])
  assert.equal(existsSync(join(dir,'events.txt')),false)
  const base = {key:null,label:'local-test',source:{sourceRef:usable[0].ref,namespace:'local_test'}}
  const discovery = await call('wizard','discover',base)
  assert.deepEqual(discovery.tools.map((t:any)=>t.name),['read-text'])
  const plan = {...base,tools:discovery.tools,selected:['read-text']}
  assert.equal((await call('wizard','review',plan)).status,'ok')
  write('.codex/config.toml',profile+"disabled_tools=['read-text']\n")
  assert.equal((await call('wizard','review',plan)).status,'source-changed')
  assert.equal((await call('wizard','discover',base)).status,'source-changed')
})

test('simple command resolves literal arguments without a shell and can be installed after review',async t=>{
  const {dir,call} = await fixture(t)
  const script = join(dir,'test server 한글.mjs')
  writeFileSync(script,'process.argv.push("synthetic-stdio","ok");await import('+
    JSON.stringify(new URL('./mcp-stdio.fixture.mjs',import.meta.url).href)+')')
  const resolve = (command:string)=>call('imports','command',{command})
  for (const line of ['', 'node "unterminated', 'node foo | echo no','node --token sensitive','npx -c run',
    'unknown-command-abc', 'node foo\nnode bar','..\\node.exe file','npx -y server & exit']) {
    const r = await resolve(line)
    assert.ok(['invalid','unsupported','unavailable'].includes(r.status),line)
    assert.equal(r.source,undefined)
  }
  const parsed = await resolve('"'+process.execPath+'" "'+script+'"')
  assert.equal(parsed.status,'ok')
  assert.deepEqual(parsed.source,{command:process.execPath,args:[script],cwd:dir,isolatedHome:true})
  assert.equal(parsed.item.label,'test-server')
  assert.equal(existsSync(join(dir,'events.txt')),false)
  const base = {key:null,label:parsed.item.label,source:{...parsed.source,namespace:parsed.item.namespace,summary:'Example'}}
  const {tools} = await call('wizard','discover',base)
  const review = await call('wizard','review',{...base,tools,selected:['read-text']})
  assert.equal(review.status,'ok')
  assert.equal((await call('library','install',{ticket:review.ticket})).count,1)
  assert.equal((await call('library','list')).items.length,1)
  const npm = await resolve('npx -y @example/fixture-server@1.0.0 "D:\\Demo Folder"')
  assert.equal(npm.status,'ok')
  assert.match(npm.source.command,/node\.exe$/i)
  assert.match(npm.source.args[0],/npx-cli\.js$/)
  assert.deepEqual(npm.source.args.slice(1),['-y','@example/fixture-server@1.0.0','D:\\Demo Folder'])
  assert.equal(npm.item.label,'fixture-server')
  assert.deepEqual(await resolve('cmd /c npx -y @example/fixture-server@1.0.0 "D:\\Demo Folder"'),npm)
  assert.equal((await resolve('cmd /c echo no')).status,'unsupported')
  // Exercise the actual npx entrypoint with a local package shim, entirely offline.
  const bin = join(dir,'node_modules/.bin')
  mkdirSync(bin,{recursive:true})
  writeFileSync(join(dir,'package.json'),JSON.stringify({name:'fixture',version:'1.0.0'}))
  writeFileSync(join(dir,'.npmrc'),'offline=true\nregistry=http://127.0.0.1:1/\n')
  writeFileSync(join(bin,'ilson-fixture'),'')
  writeFileSync(join(bin,'ilson-fixture.cmd'),'@node "%~dp0fixture.mjs"\r\n')
  writeFileSync(join(bin,'fixture.mjs'),readFileSync(script))
  const local = await resolve('npx -y ilson-fixture')
  const byNpx = await call('wizard','discover',{...base,source:{
    ...local.source,cwd:dir,namespace:'example',summary:'Example',
  }})
  assert.equal(byNpx.tools[0].name,'read-text')
})

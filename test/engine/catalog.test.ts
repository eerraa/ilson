import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { prepare, registration } from '../../src/catalog.ts'
import { requestStop, taskRef, taskSnapshot } from '../../src/task-monitor.ts'
import { hash } from '../../src/worker/protocol.ts'
import { engine, full, until } from './fixture.ts'

async function fixture(t: TestContext, limits = {}, mode = 'ok', reuse = false, idleSeconds?: number, clock?: () => number) {
  const f = await engine(t, limits, {}, false, clock)
  const c = await f.connect()
  const root = join(f.root, 'skill packs')
  const folder = join(root, 'example')
  mkdirSync(join(folder, 'references'), { recursive: true })
  const main = join(folder, 'SKILL.md')
  const doc = '---\ndescription: Prepare invoices\n---\nDetailed instructions\n'
  const ref = '세금 🎹\r\n'.repeat(3200)
  writeFileSync(main, doc)
  writeFileSync(join(folder,'references','note.md'), ref)
  const cwd = join(f.root, 'stdio 한글')
  mkdirSync(cwd)
  const config = { mcp: [{ namespace: 'local', summary: 'Sample operations', command: process.execPath,
    args: [join(import.meta.dirname, '../mcp-stdio.fixture.mjs'), 'synthetic-stdio', mode], cwd,
    tools: ['read-text', 'structured'], reuse, idleSeconds }], skills: [{ namespace: 'skills', root, skills: ['example'] }] }
  const { json, digest, count } = await prepare(config)
  assert.equal(count, 3)
  const path = join(f.root, 'reviewed file.json')
  writeFileSync(path, json)
  assert.throws(() => registration(c.connection,'demo',path,'0'.repeat(64)), /digest/)
  await f.run(...registration(c.connection,'demo',path,digest))
  const program = 'catalog-demo'
  const a = await c.add('reader',['--commands','named','--program',program])
  const events = () => readFileSync(join(cwd,'events.txt'),'utf8').trim().split('\n')
  const code = (script: string) => a.ok('pc_code', { script })
  return { f, c, a, program, path, main, events, code, doc, ref }
}
const request = 'return await tools.mcp__local__read_text({op:"once",input:{label:"한글 & quote \\""}})'

test('all commands adds only selected catalogs and keeps direct commands, reuse and revocation', async t => {
  const { c, f, program, doc } = await fixture(t, {}, 'session', true)
  const plain = await c.add('plain',full)
  const index = {script:'return ALL_TOOLS.map(t=>t.name)'}
  assert.equal((await plain.ok('pc_code',index)).value.length,8)
  const mixed = await c.add('mixed',[...full,'--catalog','demo'])
  assert.equal((await mixed.ok('pc_code',index)).value.length,11)
  const direct = await mixed.ok('pc_exec',{op:'node',program:process.execPath,args:['--version']})
  assert.equal(direct.output.trim(),process.version)
  const call = (op: string) => mixed.ok('pc_code',{script:localCall(op)})
  const first = await call('alpha')
  assert.equal(first.value.value,'alpha:1')
  assert.deepEqual((await call('alpha')).value,first.value)
  assert.equal((await call('beta')).value.value,'beta:2')
  const skill = await mixed.ok('pc_code',{script:'return await tools.mcp__skills__example({op:"doc",input:{}})'})
  assert.equal(skill.value.value.text,doc)
  await mixed.error('pc_exec',{op:'cwd',program,args:['{}'],cwd:'another'},'denied')
  await f.run('grant','renew',c.connection,'mixed','--hours','2')
  await f.run('program','remove',c.connection,program)
  await mixed.error('pc_code',index,'denied')
  assert.equal((await plain.ok('pc_code',index)).value.length,8)
})

test('catalog selection requires an approved bridge and never implies arbitrary commands', async t => {
  const { c, f, program } = await fixture(t)
  const reader = await c.add('only',['--catalog','demo'])
  assert.equal((await reader.ok('pc_code',{script:localCall('cold')})).value.value,'value\ncold')
  await reader.error('pc_exec',{op:'direct',program:process.execPath,args:['--version']},'denied')
  await f.run('program','set',c.connection,'catalog-fake','--',process.execPath,'--version')
  await assert.rejects(c.add('fake',[...full,'--catalog','fake']),/registered catalog/)
  await assert.rejects(c.add('missing',[...full,'--catalog','absent']),/registered catalog/)
  await assert.rejects(c.add('dup',['--commands','named','--program',program,'--catalog','demo']),/Duplicate/)
  await assert.rejects(c.add('off',['--commands','none','--catalog','demo']),/require named/)
  await assert.rejects(c.add('legacy',[...full,'--program',program]),/--commands named/)
  await assert.rejects(c.add('long',['--catalog','demo','--hours','73']),/72/)
  await f.run('ceiling','set',c.connection,'--folder',f.project)
  await assert.rejects(c.add('blocked',['--catalog','demo']),/ceiling/)
})

test('named writer can save a catalog result but cannot run an arbitrary command', async t => {
  const { c, a, program } = await fixture(t)
  const writer = await c.add('writer',['--write','--commands','named','--program',program])
  const result = await writer.ok('pc_code', { script:
    'const r=await tools.mcp__local__read_text({op:"read",input:{label:"demo"}});' +
    'if(r.error)return r.error; return await tools.pc_write({op:"save",path:"result.txt",mode:"create",content:r.value})' })
  assert.ok(result.value.version)
  assert.equal((await writer.ok('pc_read',{path:'result.txt'})).text,'value\ndemo')
  await writer.error('pc_exec',{op:'shell',shell:'powershell',script:'exit 0'},'denied')
  await writer.error('pc_exec',{op:'direct',program:process.execPath,args:['--version']},'denied')
  await a.error('pc_write',{op:'save',mode:'create',path:'other.txt',content:'data'},'denied')
})

test('fixed MCP tools narrow discovery and check direct and warm calls before disclosing data', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const cwd = join(f.root, 'restricted')
  mkdirSync(cwd)
  const fixed = { name:'read-text', description:'Only the approved label.', input:{label:'sample'},
    resultSha256:hash(JSON.stringify('value\nsample')) }
  const config = (tools: unknown[]) => ({ mcp: [{ namespace:'limited', summary:'Fixed tools',
    command:process.execPath, args:[join(import.meta.dirname,'../mcp-stdio.fixture.mjs'),'synthetic-stdio','ok'],
    cwd, reuse:true, tools }] })
  await assert.rejects(prepare(config([fixed,'read-text'])), /Invalid MCP source/)
  await assert.rejects(prepare(config([{...fixed,input:{}}])), /does not fit the tool: input must have required property 'label'/)
  await assert.rejects(prepare(config([{...fixed,resultSha256:'bad'}])))
  const events = () => readFileSync(join(cwd,'events.txt'),'utf8').trim().split('\n')
  for (const changed of [false,true]) {
    const label = changed ? 'mismatch' : 'approved'
    const spec = changed ? {...fixed,resultSha256:'0'.repeat(64)} : fixed
    const {json,digest} = await prepare(config([spec]))
    const path = join(f.root, label+'.json')
    writeFileSync(path,json)
    await f.run(...registration(c.connection,label,path,digest))
    const program = 'catalog-'+label
    const a = await c.add(label,['--commands','named','--program',program])
    const call = (op: string,input: object) => a.ok('pc_code',{
      script:'return await tools.mcp__limited__read_text('+JSON.stringify({op,input})+')' })
    const api = (await a.ok('pc_code',{script:'return await api("limited.read_text")'})).value
    assert.match(api,/label: "sample"/)
    assert.match(api,/Only the approved label/)
    assert.doesNotMatch(api,/Fixed text|resultSha256/)
    const r = await call('ok',fixed.input)
    if (changed) {
      assert.equal(r.value.error.code,'changed')
      const saved = await a.ok('pc_job',{job:r.value.job})
      assert.doesNotMatch(saved.output,/sample/)
      continue
    }
    assert.equal(r.value.value,'value\nsample')
    const before = events()
    assert.equal((await call('other',{label:'other'})).value.error.code,'invalid')
    for (const [i,input] of [{},{label:'other'},{label:'sample',extra:true}].entries()) {
      const r = await a.ok('pc_exec',{op:'direct'+i,program,
        args:[JSON.stringify({namespace:'limited',name:'read-text',input})]})
      assert.equal(r.code,1)
      assert.equal(JSON.parse(r.output).error.code,'invalid')
      assert.match(JSON.parse(r.output).error.message,/was not called/)
    }
    assert.deepEqual(events().filter(x=>x!=='exit'),before.filter(x=>x!=='exit'))
  }
})

test('only granted catalogs appear, and discovery never starts the server', async t => {
  const { f, c, a, program, path, events, code } = await fixture(t)
  assert.equal((await c.rpc('tools/list',{})).tools.length, 9)
  const other = await c.add('other',[])
  const index = 'return [await api(), ALL_TOOLS.map(t=>t.name)]'
  const bare = (await other.ok('pc_code',{script:index})).value
  assert.equal(bare[1].length,8)
  assert.doesNotMatch(JSON.stringify(bare), /Sample operations|mcp__/)
  const before = events()
  const [overview,names] = (await code(index)).value
  assert.equal(names.length,11)
  assert.match(overview,/Sample operations/)
  assert.doesNotMatch(overview,/Fixed text|read_text|Detailed instructions/)
  const details = await code('return [await api("local.read_text"), await searchTools("invoices",{namespace:"skills",limit:1})]')
  assert.match(details.value[0], /mcp__local__read_text/)
  assert.equal(details.value[1][0].name, 'mcp__skills__example')
  assert.doesNotMatch(JSON.stringify([names,details]), /hidden|skill packs|stdio 한글|Detailed instructions|fixture.mjs/)
  assert.deepEqual(events(),before)
  for (const args of [[JSON.stringify({namespace:'local',name:'hidden',input:{label:'x'}})], ['{}','{}']]) {
    const denied = await a.ok('pc_exec',{op:'bad'+args.length,program,args})
    assert.equal(denied.code,1)
    assert.equal(JSON.parse(denied.output).error.code,'catalog_failed')
  }
  await other.error('pc_exec',{op:'ungranted',program,args:[]},'denied')
  writeFileSync(path,'{}')
  await a.error('pc_code',{script:request},'script_error')
  assert.equal((await a.ok('pc_exec',{op:'stale',program,args:['{}']})).code,1)
  assert.deepEqual(events(),before)
  await f.run('grant','end',c.connection,a.agent)
  await a.error('pc_code',{script:index},'denied')
})

test('a registered catalog whose file is gone is named and takes only its own tools with it', async t => {
  const { f, c } = await fixture(t)
  const root = join(f.root,'more')
  mkdirSync(join(root,'example'),{recursive:true})
  writeFileSync(join(root,'example','SKILL.md'),'---\ndescription: Send letters\n---\nText\n')
  const { json, digest } = await prepare({mcp:[],skills:[{namespace:'letters',root,skills:['example']}]})
  const path = join(f.root,'letters.json')
  writeFileSync(path,json)
  await f.run(...registration(c.connection,'post',path,digest))
  const b = await c.add('both',[...full,'--catalog','demo','--catalog','post'])
  const letter = 'return (await tools.mcp__letters__example({op:"read",input:{}})).value.text'
  assert.match((await b.ok('pc_code',{script:letter})).value,/Text/)
  renameSync(path,path+'.away')
  const gone = /Catalog post cannot be used now/
  const refused = await b.call('pc_code',{script:letter})
  assert.equal(refused.error.code,'script_error')
  assert.match(refused.error.message,gone)
  const found = await b.ok('pc_code',{script:'const {groups,unavailable}=await listGroups(); return [groups.map(g=>g.name),unavailable,await tools.pc_read({path:"test.txt"})]'})
  assert.deepEqual(found.value[0],['local','skills'])
  assert.match(found.value[1],gone)
  assert.equal(found.value[2].text,'original')
  assert.equal((await b.ok('pc_code',{script:localCall('other')})).value.value,'value\nother')
  assert.match((await b.call('pc_code',{script:'return await findTools({namespace:"letters"})'})).error.message,gone)
  assert.equal((await b.ok('pc_exec',{op:'direct',program:'catalog-post',args:[JSON.stringify({namespace:'letters',name:'example',input:{}})]})).code,1)
  renameSync(path+'.away',path)
  assert.match((await b.ok('pc_code',{script:letter.replace('"read"','"again"')})).value,/Text/)
})

test('MCP jobs replay once and structured data and skills work inside one script', async t => {
  const { a, code, events, doc, main, ref } = await fixture(t)
  const first = await code(request)
  assert.equal(first.value.value,'value\n한글 & quote "',JSON.stringify(first))
  assert.equal(first.calls[0].tool,'pc_exec')
  assert.equal(first.calls[0].op,'once')
  assert.deepEqual((await code(request)).value,first.value)
  assert.equal((await a.ok('pc_job',{op:'once'})).job,first.value.job)
  assert.equal((await code(request.replace('한글','changed'))).value.error.code,'invalid')
  assert.equal(events().filter(e=>e==='call read-text').length,1)
  const malformed = await code('return await tools.mcp__local__structured({op:"x",input:{},extra:true})')
  assert.equal(malformed.value.error.code,'invalid')
  assert.deepEqual(malformed.calls,[])
  const result = await code([
    'const read=tools.mcp__skills__example',
    'const {value:v}=await read({op:"main",input:{}})',
    'const {path,version}=v.files[0]',
    'let text="", cursor, count=0',
    'do { const {value:p}=await read({op:"ref"+count++,input:{path,version,cursor}})',
    'text+=p.text; cursor=p.nextCursor } while(cursor)',
    'const {value:s}=await tools.mcp__local__structured({op:"two",input:{label:v.text}})',
    'return [s.result,text,count]',
  ].join('\n'))
  assert.deepEqual(result.value,[doc,ref,2])
  await until(() => taskSnapshot().tasks.some(row => row.target === 'local.structured'))
  const activity = taskSnapshot().tasks
  const matching = activity.filter(row => row.ref === taskRef(first.value.job))
  assert.equal(matching.length, 1)
  assert.equal(matching[0]!.target, 'local.read-text')
  assert.ok(activity.some(row => row.target === 'skills.example' && row.result === 'ok'))
  assert.doesNotMatch(JSON.stringify(activity), /quote|synthetic-stdio|invoices|note\.md/)
  writeFileSync(main,doc+'changed')
  assert.equal((await code('return await tools.mcp__skills__example({op:"changed",input:{}})')).value.error.code,'changed')
})

test('incomplete job output cannot become a successful catalog value', async t => {
  const { code } = await fixture(t,{jobOutputBytes:12})
  const r = await code(request)
  assert.equal(r.value.error.code,'incomplete')
  assert.ok(r.value.job)
  assert.ok(!('value' in r.value))
})

test('a script gets the server\'s reason for an error, never its diagnostics', async t => {
  const { code } = await fixture(t, {}, 'fail')
  const r = await code(request)
  assert.deepEqual(r.value.error, { code:'tool_error',
    message:'The tool reported an error: No such run: 한글 & quote "\nThe tool may already have changed something.' })
  assert.doesNotMatch(JSON.stringify(r), /fixture-only/)
})

test('a tool error or a wrong input leaves a reused server and its session alone', async t => {
  const { code, events } = await fixture(t, {}, 'session', true)
  const first = (await code(localCall('first'))).value
  assert.equal(first.value,'first:1')
  assert.equal((await code(localCall('bad','refuse'))).value.error.code,'tool_error')
  assert.equal((await code('return await tools.mcp__local__read_text({op:"wrong",input:{}})')).value.error.code,'invalid')
  const next = (await code(guarded('next',first.session))).value
  assert.equal(next.value,'next:3',JSON.stringify(next))
  assert.equal(next.session,first.session)
  assert.equal(events().filter(e=>e==='start').length,2)
})

test('a long input reaches the server whole, with and without reuse', async t => {
  for (const reuse of [false, true]) {
    const { code } = await fixture(t, {}, 'ok', reuse)
    const send = (count: number) => code('const label = "한글 \\"q\\" \\\\ \\n".repeat(' + count + ');' +
      'const r = await tools.mcp__local__read_text({op:"long" + label.length,input:{label}}); return r.error ?? [label.length, r.value === "value\\n" + label]')
    assert.deepEqual((await send(20000)).value, [200000, true])
    assert.deepEqual((await send(100000)).value, { code:'too_large', message:'Inner request too large. The limit is 1 MiB' })
  }
})

test('cancel a running catalog job by op, then replay without another dispatch', async t => {
  const { a, code, events } = await fixture(t, {}, 'delay')
  const pending = code(request)
  await until(() => events().includes('call read-text'), 12000)
  const stop = await a.ok('pc_job',{op:'once',cancel:true,waitSeconds:5})
  assert.equal(stop.status,'cancelled')
  const result = (await pending).value
  assert.equal(result.job,stop.job)
  assert.equal(result.error.code,'incomplete')
  assert.deepEqual((await code(request)).value,result)
  assert.equal(events().filter(e=>e==='call read-text').length,1)
})

test('catalog replies join full UTF-8 pages without preview bytes', async t => {
  const { code } = await fixture(t,{answerBytes:4096})
  const r = await code('const r=await tools.mcp__local__read_text({op:"multi",input:{label:"한🎵".repeat(1600)}});' +
    'return r.value === "value\\n" + "한🎵".repeat(1600)')
  assert.equal(r.value,true)
  assert.ok(r.calls.filter((c: {tool:string})=>c.tool==='pc_job').length > 1)
})

const localCall = (op: string, label = op) =>
  'return await tools.mcp__local__read_text(' + JSON.stringify({ op, input: { label } }) + ')'

test('MCP reuse is opt-in, scoped to one agent, and always checks the live definition', async t => {
  const { c, code, events, program, f, a } = await fixture(t, {}, 'session', true)
  const before = events().length
  const first = await code(localCall('alpha'))
  assert.equal(first.value.value, 'alpha:1', JSON.stringify(first))
  const second = await code(localCall('beta'))
  assert.equal(second.value.value, 'beta:2')
  assert.notEqual(first.value.job, second.value.job)
  assert.deepEqual((await code(localCall('beta'))).value, second.value)
  assert.deepEqual(events().slice(before), ['start','list','list','call read-text','list','list','call read-text'])
  const other = await c.add('other', ['--commands','named','--program',program])
  const separate = await other.ok('pc_code', { script: localCall('alpha') })
  assert.equal(separate.value.value, 'alpha:1')
  assert.notEqual(first.value.job, separate.value.job)
  assert.equal((await code(localCall('gamma'))).value.value,'gamma:3')
  await f.run('grant','end',c.connection,a.agent)
  await a.error('pc_code',{script:localCall('revoked')},'denied')
  await until(() => !a.worker())
  assert.equal((await other.ok('pc_code',{script:localCall('beta')})).value.value,'beta:2')
})

test('sleep uses wall time without receipts, respects deadlines and leaves no pending wait', async t => {
  const { code, a } = await fixture(t)
  const start = performance.now()
  const result = await code('await sleep(120); return 42')
  assert.equal(result.value, 42)
  assert.deepEqual(result.calls, [])
  assert.ok(performance.now() - start >= 115)
  for (const expression of ['sleep(0)','sleep(10001)','sleep("100")','sleep(1.5)','Promise.all([sleep(90),sleep(90)])']) {
    await a.error('pc_code',{script:'await ' + expression},'script_error')
  }
  await a.error('pc_code',{script:'// @options: {"timeout_ms":600}\nawait sleep(5000)'},'deadline')
  assert.equal((await code('await sleep(1); return 7')).value,7)
})

test('an opted-in session expires at its idle limit and starts fresh on the next operation', async t => {
  const { code, events } = await fixture(t, {}, 'session', true, 1)
  const first = await code(localCall('first'))
  assert.equal(first.value.value,'first:1')
  const expired = await code('await sleep(1400);' + guarded('expired',first.value.session))
  assert.equal(expired.value.error.code, 'session_lost')
  assert.equal(events().filter(e=>e==='call read-text').length, 1)
  const next = await code(localCall('after'))
  assert.equal(next.value.value,'after:1')
  assert.notEqual(next.value.session,first.value.session)
})

const guarded = (op: string, expectedSession: string) =>
  'return await tools.mcp__local__read_text(' + JSON.stringify({ op, input: { label: op }, expectedSession }) + ')'

test('MCP generation checks reject stale calls before dispatch and preserve a replacement client', async t => {
  const { a, code, events } = await fixture(t, {}, 'session', true)
  const schema = (await code('return await api("mcp__local__read_text")')).value
  assert.match(schema, /expectedSession/)
  const first = (await code(localCall('begin'))).value
  assert.equal(typeof first.session, 'string')
  const second = (await code(guarded('step',first.session))).value
  assert.equal(second.session,first.session)
  assert.equal(second.value,'step:2')
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  assert.deepEqual((await code(localCall('begin'))).value,first)
  const stale = guarded('stale',first.session)
  const failed = (await code(stale)).value
  assert.equal(failed.error.code,'session_lost')
  const fresh = (await code(localCall('fresh'))).value
  assert.notEqual(first.session,fresh.session)
  assert.deepEqual((await code(stale)).value,failed)
  assert.equal((await code(guarded('wrong',first.session))).value.error.code,'session_lost')
  assert.equal((await code(guarded('continue',fresh.session))).value.value,'continue:2')
  assert.equal(events().filter(e=>e==='call read-text').length,4)
})

test('a server without reuse starts fresh for each new op', async t => {
  const { code } = await fixture(t, {}, 'session')
  const invalid = await code(guarded('stale','previous'))
  assert.equal(invalid.value.error.code,'invalid')
  assert.deepEqual(invalid.calls,[])
  for (const op of ['one','two']) assert.equal((await code(localCall(op))).value.value,op + ':1')
})

test('a changed definition on the same stdio connection prevents the second dispatch', async t => {
  const { code, events } = await fixture(t, {}, 'drift', true)
  assert.equal((await code(localCall('first'))).value.value,'value\nfirst')
  assert.equal((await code(localCall('second'))).value.error.code,'changed')
  assert.equal(events().filter(e=>e==='call read-text').length,1)
})

test('a complete escaped MCP answer fits the default budget without calling the tool twice', async t => {
  const { code, events } = await fixture(t, {}, 'escaped', true)
  const result = await code('const r=await tools.mcp__local__read_text({op:"big",input:{label:"demo"}});' +
    'return r.error ?? (r.value === String.fromCharCode(92).repeat(390000))')
  assert.equal(result.value,true,JSON.stringify(result.value))
  assert.equal(events().filter(e=>e==='call read-text').length,1)
})

test('tiny log pages give an explicit way to retrieve a large catalog result', async t => {
  const { code, events } = await fixture(t, {answerBytes:4096}, 'escaped', true)
  const result = await code(localCall('big'))
  assert.equal(result.value.error.code,'incomplete')
  assert.ok(result.value.job)
  assert.match(result.value.error.message,/pc_job.*cursor 0/)
  assert.equal(result.calls.length,32)
  assert.equal(events().filter(e=>e==='call read-text').length,1)
})

test('a cancelled warm request is never retried and does not cancel an overlapping request', async t => {
  const { a, code, events, program } = await fixture(t, {}, 'session', true)
  assert.equal((await code(localCall('first'))).value.value,'first:1')
  const pending = code(localCall('hold','pause'))
  await until(() => events().filter(e=>e==='call read-text').length===2,12000)
  const parallel = await a.ok('pc_exec',{op:'parallel',program,
    args:[JSON.stringify({namespace:'local',name:'read-text',input:{label:'other'}})]})
  assert.equal(JSON.parse(parallel.output).value,'other:1')
  const stop = await a.ok('pc_job',{op:'hold',cancel:true,waitSeconds:5})
  assert.equal(stop.status,'cancelled')
  const result = (await pending).value
  assert.equal(result.job,stop.job)
  assert.equal(result.error.code,'incomplete')
  assert.deepEqual((await code(localCall('hold','pause'))).value,result)
  assert.equal((await code(localCall('next'))).value.value,'next:2')
  assert.equal(events().filter(e=>e==='call read-text').length,4)
})

test('manager stops one warm catalog request and preserves the agent and parallel session', async t => {
  const { a, code, events, program } = await fixture(t, {}, 'session', true, undefined, Date.now)
  assert.equal((await code(localCall('first'))).value.value,'first:1')
  const pending = code(localCall('hold','pause'))
  await until(() => events().filter(e=>e==='call read-text').length===2,12000)
  const job = await a.ok('pc_job',{op:'hold'})
  const active = () => taskSnapshot().tasks.find(row => row.ref === taskRef(job.job) && row.key)
  await until(() => !!active())
  const parallel = await a.ok('pc_exec',{op:'parallel',program,
    args:[JSON.stringify({namespace:'local',name:'read-text',input:{label:'other'}})]})
  assert.equal(JSON.parse(parallel.output).value,'other:1')
  assert.equal(requestStop(active()!.key!), true)
  assert.equal((await a.ok('pc_job',{op:'hold',waitSeconds:6})).status,'cancelled')
  assert.equal((await pending).value.error.code,'incomplete')
  assert.equal((await code(localCall('next'))).value.value,'next:2')
})

test('loss of a reused stdio server records one outcome and a fresh op recovers', async t => {
  const { code, events } = await fixture(t, {}, 'session', true)
  await code(localCall('first'))
  const result = (await code(localCall('lost','disconnect'))).value
  assert.equal(result.error.code,'mcp_failed')
  assert.deepEqual((await code(localCall('lost','disconnect'))).value,result)
  assert.equal((await code(localCall('next'))).value.value,'next:1')
  assert.equal(events().filter(e=>e==='call read-text').length,3)
})

test('per-job timeouts still apply to a warm server and discard its process', async t => {
  const { a, code, program } = await fixture(t, {}, 'session', true)
  assert.equal((await code(localCall('first'))).value.value,'first:1')
  const late = await a.ok('pc_exec',{op:'short',program,timeoutSeconds:0.35,
    args:[JSON.stringify({namespace:'local',name:'read-text',input:{label:'pause'}})]})
  assert.equal(late.status,'timed_out')
  assert.equal((await code(localCall('next'))).value.value,'next:1')
})

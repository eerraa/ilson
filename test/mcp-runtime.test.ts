import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hash } from '../src/worker/protocol.ts'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { prepareMcp, callMcp, type ServerSlot } from '../src/worker/mcp-runtime.ts'
import { userVariables } from '../src/worker/sync-catalog.ts'
import type { McpSource } from '../src/worker/catalog-types.ts'

const script = resolve(import.meta.dirname, 'mcp-stdio.fixture.mjs')
function fixture(t: TestContext) {
  const temp = resolve(import.meta.dirname, '../.tmp')
  mkdirSync(temp, { recursive: true })
  const cwd = mkdtempSync(join(temp, 'mcp test 한글 '))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }))
  const source = (mode = 'fixed', tools = ['structured', 'read-text']): McpSource => ({
    namespace: 'sample', summary: 'Test only', command: process.execPath,
    cwd, args: [script, 'synthetic-stdio', mode], tools,
  })
  const events = () => readFileSync(join(cwd,'events.txt'), 'utf8').trimEnd().split('\n')
  return { source, events }
}

test('approved assets are copied into an isolated home and checked before a server starts', async t => {
  const { source, events } = fixture(t)
  const input = source('asset',['read-text'])
  const path = join(input.cwd,'approved.exr')
  writeFileSync(path,'approved')
  const assets = [{ path, sha256:hash('approved') }]
  for (const options of [{assets},{idleSeconds:2},{idleSeconds:601,reuse:true},{pngMaxEdge:512}]) {
    await assert.rejects(prepareMcp({...input,...options}),/Invalid MCP source/)
  }
  const config = {...input,assets,isolatedHome:true}
  const [entry] = await prepareMcp(config)
  assert.doesNotMatch(JSON.stringify(entry), /approved.exr|sha256|ilson-cache/)
  assert.equal(await callMcp(config,entry!,{label:'read'}),'approved')
  const before = events()
  await assert.rejects(prepareMcp({...config,assets:[...assets,...assets]}))
  writeFileSync(path,'changed')
  await assert.rejects(callMcp(config,entry!,{label:'read'}),{code:'changed'})
  assert.deepEqual(events(),before)
})

test('stdio catalog filters paged listings, validates, calls once and exits', async t => {
  const { source, events } = fixture(t)
  const config = source()
  const entries = await prepareMcp(config)
  assert.deepEqual(entries.map(entry => entry.name), config.tools)
  const [object, text] = entries
  assert.equal(text!.description, 'Fixed text')
  assert.deepEqual(text!.inputSchema.required, ['label'])
  assert.deepEqual(object!.outputSchema?.required, ['result'])
  assert.ok(!('outputSchema' in text!))
  assert.deepEqual(Object.keys(text!).sort(), ['description','inputSchema','name','namespace','summary'])
  const label = 'print("data only")'
  assert.deepEqual(await callMcp(config,JSON.parse(JSON.stringify(object)),{ label }), { result:label })
  assert.equal(await callMcp(config,text!,{ label }), 'value\n'+label)
  assert.deepEqual(events(), ['start','list','list','exit', 'start','list','list','call structured','exit',
    'start','list','list','call read-text','exit'])
})

test('stdio never invokes an unapproved, ambiguous, changed or invalid request', async t => {
  const { source, events } = fixture(t)
  const [object,text] = await prepareMcp(source())
  const before = events()
  const input = { label:'test' }
  await assert.rejects(callMcp(source(),{...text!,name:'hidden'},input), /not allowed/)
  await assert.rejects(callMcp(source(),{...text!,namespace:'other'},input), /not allowed/)
  for (const patch of [{command:'node'},{cwd:'.'},{tools:[]},{tools:['read-text','read-text']},{timeoutMs:0}]) {
    await assert.rejects(prepareMcp({...source(),...patch}), /Invalid MCP source/)
  }
  assert.deepEqual(events(), before)
  await assert.rejects(prepareMcp(source('fixed',['missing'])), /offers no tool named missing/)
  await assert.rejects(prepareMcp(source('cycle',['read-text'])), /Incomplete MCP catalog/)
  await assert.rejects(prepareMcp(source('duplicate',['read-text'])), /more than one tool named read-text/)
  await assert.rejects(callMcp(source('changed'),text!,input), /definition changed/)
  await assert.rejects(callMcp(source('changed-input'),text!,input), /definition changed/)
  await assert.rejects(callMcp(source('changed-output'),object!,input), /definition changed/)
  const wrong = (label: Record<string, unknown>, message: string) => assert.rejects(callMcp(source(), text!, label), { code:'invalid', keep:true,
    message:'The input does not fit the tool: ' + message + '\nThe tool was not called. Check await api(name), then use a new op.' })
  await wrong({label:42}, 'input/label must be string')
  await wrong({}, "input must have required property 'label'")
  await wrong({label:'x',other:1}, 'input must NOT have additional properties')
  await assert.rejects(callMcp(source(), text!,{label:'x'.repeat(1024*1024)}), /too large[^]*was not called/)
  assert.ok(!events().some(event=>event.startsWith('call ')))
})

test('a failed call tells the reason and whether the tool may have changed something', async t => {
  const { source, events } = fixture(t)
  const [object,text] = await prepareMcp(source())
  const after = '\nThe tool may already have changed something.'
  const failed = async (mode: string, label = 'x', entry = text!) => {
    const error = await callMcp(source(mode),entry,{label}).then(() => assert.fail('no failure'), e => e)
    // The server writes this to its stderr, which can hold anything.
    assert.doesNotMatch(error.message, /fixture-only/)
    return { code:error.code, keep:error.keep, message:error.message }
  }
  assert.deepEqual(await failed('fail'), { code:'tool_error', keep:true, message:'The tool reported an error: No such run: x' + after })
  assert.equal((await failed('fail','mute')).message, 'The tool reported an error without a reason' + after)
  const long = (await failed('fail','long')).message
  assert.match(long, /^The tool reported an error: first x+\n\[\d+ characters left out\]\nx+ last\n/)
  assert.ok(long.length < 8200)
  assert.deepEqual(await failed('throw'), { code:'mcp_failed', keep:true, message:'The MCP server answered with an error: No such run: x' + after })
  assert.match((await failed('image')).message, /^The answer holds image content[^]*"png": true/)
  assert.deepEqual(await failed('large'), { code:'too_large', keep:false, message:'The answer is too large. The limit is 1 MiB' + after })
  assert.match((await failed('bad-output','x',object!)).message, /does not match the tool's output schema: data\/result must be string/)
  assert.deepEqual(await failed('session','disconnect'),
    { code:'mcp_failed', keep:false, message:'The MCP server ended the connection without an answer' + after })
  assert.equal(events().filter(event=>event.startsWith('call ')).length, 8)
  const missing = { ...source(), args:[script + '.missing'] }
  await assert.rejects(callMcp(missing,text!,{label:'x'}), { code:'mcp_failed', message:'The MCP server could not be started\nThe tool was not called.' })
})

test('each tool of a reused connection is checked by its own output schema, also where both carry the same $id', async t => {
  const { source } = fixture(t)
  const config = { ...source('same-id', ['structured','count']), reuse: true }
  const [text,count] = await prepareMcp(config), slot: ServerSlot = {}
  const call = (entry: typeof text, label: string) => callMcp(config,entry!,{label},slot,undefined,'binding')
  try {
    assert.deepEqual(await call(text,'x'), {result:'x'})
    assert.deepEqual(await call(count,'42'), {result:42})
    await assert.rejects(call(count,'x'), /does not match the tool's output schema: data\/result must be number/)
    assert.ok(slot.current)
  } finally { await slot.current?.client.close() }
})

test('large live lists keep server order, restrict fixed declarations and reject only selected duplicates', async t => {
  const { source, events } = fixture(t)
  const config = { ...source('many'), tools: [], reuse: true }
  const entry = { namespace:config.namespace,summary:config.summary,name:'list_tools',description:'',inputSchema:{type:'object'} }
  const live = { list:entry.name,invoke:'call_tool' }
  const list = (input:Parameters<typeof callMcp>[0]) => callMcp(input,entry,{},undefined,undefined,undefined,live) as Promise<typeof entry[]>
  const rows = await list(config)
  assert.equal(rows.length,3200)
  assert.equal(rows[0]!.name,'probe-0')
  assert.equal(rows.at(-1)!.name,'probe-3199')
  assert.equal(events().filter(e=>e==='list').length,16)
  const fixed = { name:'probe-3199',description:'Approved only',input:{label:'fixed'} }
  const selected = await list({...config,tools:[fixed,'probe-1']})
  assert.deepEqual(selected.map(t=>t.name),['probe-1',fixed.name])
  assert.deepEqual(selected[1],{name:fixed.name,description:fixed.description,inputSchema:{
    type:'object',required:['label'],properties:{label:{type:'string',enum:['fixed']}},additionalProperties:false,
  }})
  assert.deepEqual(await list(source('duplicate',['structured'])),[])
  await assert.rejects(list(source('duplicate',['read-text'])),/more than one tool named read-text/)
  const huge=Array.from({length:1000},(_,i)=>({name:'probe-'+i,description:'d'.repeat(1000),input:{label:'fixed'}}))
  await assert.rejects(list({...config,tools:huge}),{code:'too_large',keep:true,
    message:'The enabled tool list exceeds 1 MiB. Select fewer tools in Ilson, then use a new op.\nThe tool was not called.'})
  const raw=source('sparse',['probe-1'])
  await assert.rejects(list({...raw,args:[...raw.args,'22000']}),{code:'too_large',
    message:"The MCP server's tool list exceeds 1 MiB. Reduce the list on the server before retrying.\nThe tool was not called."})
  assert(!events().some(e=>e.startsWith('call ')))
})

test('a tool may succeed without anything to say', async t => {
  const { source } = fixture(t)
  const text = (await prepareMcp(source()))[1]!
  assert.equal(await callMcp(source('empty'),text,{label:'x'}), null)
})

test('stdio keeps fixed argument boundaries and a minimal environment', async t => {
  const { source } = fixture(t)
  const config = source('environment')
  config.args.push('one value', 'A&B')
  const text = (await prepareMcp(config))[1]!
  process.env.ILSON_FIXTURE_MARKER='sentinel'
  try {
    const info = JSON.parse(await callMcp(config, text, {label:'test'}) as string)
    assert.deepEqual(info, {sentinel:false,profile:false,systemCa:'1',extra:['one value','A&B'],cwd:config.cwd})
  } finally { delete process.env.ILSON_FIXTURE_MARKER }
})

test('a server with the owner\'s user folder gets the usual variables and no others', async t => {
  const { DEFAULT_INHERITED_ENV_VARS } = await import('@modelcontextprotocol/client/stdio')
  assert.deepEqual(userVariables, DEFAULT_INHERITED_ENV_VARS.toSorted())
  const { source } = fixture(t)
  const config = { ...source('environment'), isolatedHome:false }
  const text = (await prepareMcp(config))[1]!
  process.env.ILSON_FIXTURE_MARKER='sentinel'
  try {
    const info = JSON.parse(await callMcp(config, text, {label:'test'}) as string)
    assert.deepEqual([info.sentinel,info.profile,info.systemCa], [false,!!process.env.USERPROFILE,'1'])
    const paths = JSON.parse(await callMcp({ ...config, args:[script,'synthetic-stdio','home'] }, text, {label:'test'}) as string)
    assert.deepEqual(paths.slice(1,5), ['USERPROFILE','APPDATA','LOCALAPPDATA','TEMP'].map(k => process.env[k] ?? null))
  } finally { delete process.env.ILSON_FIXTURE_MARKER }
})

test('isolated homes separate bindings and agent temp directories', async t => {
  const { source } = fixture(t)
  const config = { ...source('home'), isolatedHome:true }
  const original = process.env.TEMP
  try {
    process.env.TEMP = config.cwd
    const text = (await prepareMcp(config))[1]!
    const home = async (binding:string) => {
      const paths = JSON.parse(await callMcp(config,text,{label:'test'},undefined,undefined,binding) as string)
      assert.equal(new Set(paths).size,1)
      assert.ok(paths[0].startsWith(join(process.env.TEMP!, 'mcp-')))
      assert.equal(paths[0].length,join(process.env.TEMP!, 'mcp-').length + 32)
      return paths[0]
    }
    const first = await home('manifest')
    assert.equal(await home('manifest'),first)
    assert.notEqual(await home('other'),first)
    process.env.TEMP = join(config.cwd,'second')
    assert.notEqual(await home('manifest'),first)
  } finally {
    if (original === undefined) delete process.env.TEMP
    else process.env.TEMP = original
  }
})

test('a server that says nothing about its protocol is taken for an old one, within its own time limit', async t => {
  const { source } = fixture(t)
  const config = source('fixed',['read-text']), script = join(config.cwd,'quiet.mjs')
  writeFileSync(script, `import { createInterface } from 'node:readline'
for await (const line of createInterface({ input:process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  const result = method === 'initialize' ? { protocolVersion:params.protocolVersion, capabilities:{ tools:{} }, serverInfo:{ name:'old', version:'1' } } :
    method === 'tools/list' ? { tools:[{ name:'read-text', inputSchema:{ type:'object' } }] } : undefined
  if (result) console.log(JSON.stringify({ jsonrpc:'2.0', id, result }))
}`)
  assert.deepEqual((await prepareMcp({...config,args:[script],timeoutMs:3000})).map(entry => entry.name), ['read-text'])
})

test('stdio deadlines include discovery and execution', async t => {
  const { source, events } = fixture(t)
  const text = (await prepareMcp(source()))[1]!
  await assert.rejects(prepareMcp({...source('wait-list'), timeoutMs:1500}), {code:'deadline',message:'No answer from the MCP server within 1.5 s'})
  await assert.rejects(callMcp({...source('wait-list'),timeoutMs:1500},text,{label:'x'}), /within 1\.5 s\nThe tool was not called/)
  await assert.rejects(callMcp({...source('delay'),timeoutMs:1500},text,{label:'x'}), /within 1\.5 s\nThe tool may already have changed something/)
  assert.ok(events().includes('call read-text'))
  assert.equal(events().filter(event=>event==='exit').length,4)
})

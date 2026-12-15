import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hash } from '../src/worker/protocol.ts'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { prepareMcp, callMcp } from '../src/worker/mcp-runtime.ts'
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
  await assert.rejects(prepareMcp(source('fixed',['missing'])), /one matching/)
  await assert.rejects(prepareMcp(source('cycle',['read-text'])), /Incomplete MCP catalog/)
  await assert.rejects(prepareMcp(source('duplicate',['read-text'])), /one matching/)
  await assert.rejects(callMcp(source('changed'),text!,input), /definition changed/)
  await assert.rejects(callMcp(source('changed-input'),text!,input), /definition changed/)
  await assert.rejects(callMcp(source('changed-output'),object!,input), /definition changed/)
  await assert.rejects(callMcp(source(), text!,{label:42}), /Invalid MCP arguments/)
  await assert.rejects(callMcp(source(), text!,{label:'x'.repeat(1024*1024)}), /too large/)
  assert.ok(!events().some(event=>event.startsWith('call ')))
})

test('stdio only returns data, masks diagnostics and declines unsupported replies', async t => {
  const { source, events } = fixture(t)
  const [object,text] = await prepareMcp(source())
  const call = (mode: string) => callMcp(source(mode),text!,{label:'x'})
  await assert.rejects(call('fail'), {message:'MCP tool reported an error'})
  await assert.rejects(call('throw'), {message:'MCP server or protocol failure'})
  await assert.rejects(call('image'), /Unsupported MCP content/)
  await assert.rejects(call('empty'), /Empty MCP response/)
  await assert.rejects(call('large'), /MCP server or protocol failure/)
  await assert.rejects(callMcp(source('bad-output'),object!,{label:'x'}), /MCP server or protocol failure/)
  assert.equal(events().filter(event=>event.startsWith('call ')).length, 6)
})

test('stdio keeps fixed argument boundaries and a minimal environment', async t => {
  const { source } = fixture(t)
  const config = source('environment')
  config.args.push('one value', 'A&B')
  const text = (await prepareMcp(config))[1]!
  process.env.ILSON_FIXTURE_MARKER='sentinel'
  try {
    const info = JSON.parse(await callMcp(config, text, {label:'test'}) as string)
    assert.deepEqual(info, {sentinel:false,profile:false,extra:['one value','A&B'],cwd:config.cwd})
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

test('stdio deadlines include discovery and execution', async t => {
  const { source, events } = fixture(t)
  const text = (await prepareMcp(source()))[1]!
  await assert.rejects(prepareMcp({...source('wait-list'), timeoutMs:1500}), /deadline/)
  await assert.rejects(callMcp({...source('delay'),timeoutMs:1500},text,{label:'x'}), /deadline/)
  assert.ok(events().includes('call read-text'))
  assert.equal(events().filter(event=>event==='exit').length,3)
})

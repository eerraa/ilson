import assert from 'node:assert/strict'
import test from 'node:test'
import { discoveryGuide, efforts } from '../../src/effort.ts'
import { engine } from './fixture.ts'

test('initialize exposes the connection workflow only while the guide is enabled', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example', version: '1.0' } }
  const initialize = () => c.rpc('initialize', params)
  const names = async () => (await c.rpc('tools/list', {})).tools.map((tool: { name: string }) => tool.name).sort()
  const check = async (guide: string) => {
    const { instructions } = await initialize()
    assert.match(instructions, /approved scope\. Stop on denial/)
    assert.doesNotMatch(instructions, /GUIDE\.md|madang|agent-profiles/i)
    assert.match(instructions, /Inspect.*edit.*test.*verify results/)
    assert.match(instructions, /check files or pc_job before retrying/)
    assert.ok(instructions.endsWith(guide))
    assert.ok(instructions.length <= 512)
  }
  await check(discoveryGuide())
  const tools = await names()
  assert.deepEqual(tools, ['pc_code', 'pc_edit', 'pc_exec', 'pc_glob', 'pc_grep', 'pc_job', 'pc_read', 'pc_write'])
  for (const effort of efforts) {
    await f.list('harness', 'profile', c.connection, effort)
    await check(discoveryGuide(effort))
  }
  const before = (await initialize()).instructions
  await f.run('harness', 'off', '--json')
  assert.equal(Object.hasOwn(await initialize(), 'instructions'), false)
  assert.deepEqual(await names(), tools)
  await f.run('harness', 'on', '--json')
  assert.equal((await initialize()).instructions, before)
})

test('root access reflects only the selected grant, including from Code Mode with guidance off', async t => {
  const f = await engine(t)
  const c = await f.connect()
  await f.run('program', 'set', c.connection, 'check', '--', process.execPath, 'private-argument')
  const reader = await c.add('reader', [])
  const writer = await c.add('writer', ['--write', '--commands', 'named', '--program', 'check'])
  const first = await reader.ok('pc_read', { path:'.', limit:1 })
  assert.equal(first.folder, f.project)
  assert.deepEqual(first.access, { write:false, commands:'none' })
  assert.ok(first.nextCursor)
  assert.equal((await reader.ok('pc_read', { path:'.', cursor:first.nextCursor })).access, undefined)
  await f.run('harness', 'off', '--json')
  const code = await writer.ok('pc_code', { script:'return await tools.pc_read({path:"."})' })
  assert.deepEqual(code.value.access, { write:true, commands:'named' })
  assert.doesNotMatch(JSON.stringify(code), /private-argument|reader|node[.]exe/i)
  await f.run('grant', 'end', c.label, 'writer')
  await writer.error('pc_read', { path:'.' }, 'denied')
  assert.deepEqual((await reader.ok('pc_read', { path:'.' })).access, first.access)
})

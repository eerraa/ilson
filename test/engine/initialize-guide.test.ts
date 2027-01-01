import assert from 'node:assert/strict'
import test from 'node:test'
import { workingGuide } from '../../src/core/connection-guide.ts'
import { engine } from './fixture.ts'

test('server/discover exposes the connection workflow only while the guide is enabled', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const discover = () => c.rpc('server/discover', {})
  const names = async () => (await c.rpc('tools/list', {})).tools.map((tool: { name: string }) => tool.name).sort()
  const { instructions } = await discover()
  assert.match(instructions, /approved scope\. Stop when the owner denies/)
  assert.doesNotMatch(instructions, /GUIDE\.md|madang|agent-profiles/i)
  assert.match(instructions, /check files or pc_job before retrying/)
  assert.ok(instructions.endsWith(workingGuide))
  assert.ok(instructions.length <= 512)
  // The guide names the project's own rules and nothing else: how to work and how much to check is the agent's own judgement.
  assert.match(workingGuide, /^Before you change a project, read and follow every AGENTS\.md [^.]+\. Where they conflict, the deeper one wins\.$/)
  const tools = await names()
  assert.deepEqual(tools, ['pc_code', 'pc_edit', 'pc_exec', 'pc_glob', 'pc_grep', 'pc_job', 'pc_read', 'pc_view', 'pc_write'])
  const before = (await discover()).instructions
  await f.run('harness', 'off', '--json')
  assert.equal(Object.hasOwn(await discover(), 'instructions'), false)
  assert.deepEqual(await names(), tools)
  await f.run('harness', 'on', '--json')
  assert.equal((await discover()).instructions, before)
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

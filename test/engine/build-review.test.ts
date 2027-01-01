import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { hash } from '../../src/worker/protocol.ts'
import { jobOutputs } from '../../src/worker/job-outputs.ts'
import { node } from '../worker/fixture.ts'
import { engine, until } from './fixture.ts'

const copy = "require('node:fs').copyFileSync('test.txt','bundle.txt')"
const build = { ...node('pack', copy), track: ['test.txt'], produces: ['bundle.txt'] }
const check = { ...node('test', "process.exitCode=require('fs').readFileSync('bundle.txt','utf8')==='good'?0:1"),
  track: ['test.txt', 'bundle.txt'] }

test('a green check on an old bundle does not refresh the original build', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  writeFileSync(join(f.project, 'test.txt'), 'good')
  const built = await a.ok('pc_exec', build)
  jobOutputs.pc_exec.parse(built)
  assert.equal(built.inputs.state, 'match')
  assert.deepEqual(built.outputs, { state: 'match', files: [{ path: 'bundle.txt', version: hash('good'), state: 'match' }] })
  await a.error('pc_exec', { ...build, produces: ['elsewhere'] }, 'invalid')
  await a.error('pc_exec', { ...build, produces: undefined }, 'invalid')
  await a.ok('pc_edit', { path: 'test.txt', base: hash('good'), op: 'edit', edits: [{ old: 'good', new: 'broken' }] })
  const stale = await a.ok('pc_exec', check)
  assert.equal(stale.code, 0)
  assert.equal(stale.inputs.state, 'match')
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  const review = await a.ok('pc_job', { review: true })
  jobOutputs.pc_job.parse(review)
  assert.deepEqual(review.review.map((r: any) => r.op), ['test', 'edit', 'pack'])
  assert.equal(review.review[0].inputs.state, 'match')
  assert.equal(review.review[1].current, 'match')
  assert.equal(review.review[2].inputs.state, 'changed')
  assert.equal(review.review[2].outputs.state, 'match')
  assert.doesNotMatch(JSON.stringify(review), /stamp|incarnation|fingerprint|copyFileSync/)
  assert.equal((await a.ok('pc_exec', build)).inputs.state, 'changed')
  assert.equal(readFileSync(join(f.project, 'bundle.txt'), 'utf8'), 'good')
  await a.ok('pc_exec', { ...build, op: 'rebuild' })
  assert.equal((await a.ok('pc_job', { op: 'pack' })).outputs.state, 'changed')
  assert.equal((await a.ok('pc_exec', { ...check, op: 'retest' })).code, 1)
  unlinkSync(join(f.project, 'bundle.txt'))
  assert.equal((await a.ok('pc_job', { op: 'rebuild' })).outputs.state, 'unknown')
})

test('partial outputs, missing files and unchanged old artifacts cannot all be fresh', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  writeFileSync(join(f.project, 'old.txt'), 'old')
  const request = { ...node('partial', copy + ";require('fs').writeFileSync('large.bin',Buffer.alloc(17*1024*1024));process.exitCode=75"),
    track: ['test.txt'], produces: ['bundle.txt', 'old.txt', 'absent.txt', 'large.bin'] }
  const first = await a.ok('pc_exec', request)
  assert.equal(first.code, 75)
  jobOutputs.pc_exec.parse(first)
  assert.equal(first.outputs.state, 'unknown')
  assert.deepEqual(first.outputs.files.map((x: any) => [x.state, x.note]), [['match', undefined],
    ['unknown', 'The command did not change it'], ['unknown', 'Does not exist'], ['unknown', 'Over the 16 MiB compared at once']])
  writeFileSync(join(f.project, 'absent.txt'), 'added later')
  const later = await a.ok('pc_job', { op: request.op })
  assert.deepEqual(later.outputs, first.outputs)
  const r = await a.ok('pc_code', { script: 'return await tools.pc_job({review:true})' })
  assert.equal(r.value.review[0].code, 75)
  assert.deepEqual(r.value.review[0].outputs, later.outputs)
  assert.ok(r.calls[0].code === 'ok')
})

test('review retains timeout evidence and does not certify a no-op build, and certifies any kind of file', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  await a.ok('pc_exec', build)
  const noop = await a.ok('pc_exec', { ...node('noop', 'void 0'), track:build.track, produces:build.produces })
  assert.equal(noop.code, 0)
  assert.equal(noop.outputs.state, 'unknown')
  const binary = await a.ok('pc_exec', { ...node('binary', "require('fs').writeFileSync('bundle.txt',Buffer.of(0))"),
    track:build.track, produces:build.produces })
  assert.deepEqual(binary.outputs.files, [{ path:'bundle.txt', state:'match', version:hash(Buffer.of(0)) }])
  const checked = await a.ok('pc_exec', { ...node('checked', 'void 0'), track:['bundle.txt'] })
  assert.equal(checked.inputs.state, 'match')
  assert.match((await a.call('pc_exec', { ...node('gone', 'void 0'), track:['gone.bin'] })).error.message, /^gone\.bin: /)
  const timeout = await a.ok('pc_exec', { ...node('interrupted', 'setTimeout(()=>{},30000)'),
    track:build.track, produces:build.produces, timeoutSeconds:0.8 })
  assert.equal(timeout.status, 'timed_out')
  await a.ok('pc_exec', node('other', 'void 0'))
  const { review } = await a.ok('pc_job', { review:true })
  assert.deepEqual(review.map((r:any) => r.op), ['interrupted','checked','binary','noop','pack'])
  assert.deepEqual(review[0], { op:'interrupted', job:timeout.job, status:'timed_out' })
})

test('review observes partial edits across a real worker loss without script state or a known op', async t => {
  const f = await engine(t)
  const root = f.project
  const resumed = await (await f.connect()).add('author', ['--write'])
  writeFileSync(join(root, 'test.txt'), 'v1')
  const change = { path: 'test.txt', base: hash('v1'), op: 'save', edits: [{old: 'v1', new: 'v2'}] }
  const interrupted = resumed.call('pc_code', { script:
    'await tools.pc_edit(' + JSON.stringify(change) + ');store("phase",2);await sleep(10000)' })
  await until(() => readFileSync(join(root, 'test.txt'), 'utf8') === 'v2')
  assert.equal((await resumed.ok('pc_job', { edits: true })).edits[0].status, 'saved')
  const worker = resumed.worker()!
  worker.child.kill()
  await worker.closed
  assert.equal((await interrupted).error.code, 'worker_lost')
  const review = await resumed.ok('pc_job', { review: true })
  assert.deepEqual(review.review, [{op:'save', path:'test.txt', status:'saved', version:hash('v2'), current:'match'}])
  assert.equal((await resumed.ok('pc_code', {script:'return load("phase")'})).value, null)
  writeFileSync(join(root, 'test.txt'), 'v3')
  // Both lookups report the same edit fields; only review compares the file now.
  const { current, ...common } = (await resumed.ok('pc_job', { review: true })).review[0]
  assert.equal(current, 'changed')
  assert.deepEqual((await resumed.ok('pc_job', { edits: true })).edits, [common])
  unlinkSync(join(root, 'test.txt'))
  assert.equal((await resumed.ok('pc_job', { review: true })).review[0].current, 'unknown')
})

test('review permissions, validation before launch and pagination across later changes', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const reader = await c.add('reader', [])
  await reader.error('pc_job', { review:true }, 'denied')
  const a = await c.add('author')
  for (const bad of [{op:'test',job:'a'},{op:'test',cursor:1},{cancel:true},{waitSeconds:1},{edits:true},{cursor:'9999999999999999999'}])
    await a.error('pc_job', { review:true, ...bad }, 'invalid')
  await a.error('pc_exec', { ...build, track: undefined }, 'invalid')
  await a.error('pc_exec', { ...build, produces: ['../outside'] }, 'refused_path')
  assert.deepEqual((await a.ok('pc_job', {})).jobs, [])
  await a.ok('pc_exec', build)
  const save = (op:string) => a.ok('pc_write', { op, mode:'create', path:op, content:op })
  for (let i = 0; i < 8; i++) await save('file'+i)
  const page = await a.ok('pc_job', { review:true })
  assert.equal(page.review.length, 8)
  assert.ok(page.nextCursor)
  await save('later')
  const last = await a.ok('pc_job', { review:true, cursor:page.nextCursor })
  assert.deepEqual(last.review.map((x:any)=>x.op), ['pack'])
  assert.equal(last.nextCursor, null)
  // Naming a call reviews it alone, also one that left nothing to check.
  for (const one of [{ op:'pack' }, { job:last.review[0].job }]) assert.deepEqual(await a.ok('pc_job', { review:true, ...one }), last)
  assert.deepEqual((await a.ok('pc_job', { review:true, op:'file0' })).review, [page.review[7]])
  const { job } = await a.ok('pc_exec', node('plain', 'void 0'))
  assert.deepEqual(await a.ok('pc_job', { review:true, op:'plain' }), { review:[{ op:'plain', job, status:'exited', code:0 }], nextCursor:null })
  await a.error('pc_job', { review:true, op:'none' }, 'not_found')
  assert.deepEqual((await (await c.add('runner')).ok('pc_job', {review:true})).review, [])
})

test('Codex thread progress persists over session changes without replacing openai/session', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const a = await c.add('reader', [])
  const step = async (meta: object, value: number) => {
    const script = 'const prior=load("step");store("step",'+value+');return prior'
    const r = await c.rpc('tools/call', { name:'pc_code', arguments:{ agent:a.agent, script }, _meta:meta })
    assert.equal(r.isError, false)
    return JSON.parse(r.content[0].text).value
  }
  assert.equal(await step({}, 1), null)
  assert.equal(await step({threadId:'one',sessionId:'a'}, 2), null)
  assert.equal(await step({threadId:'two',sessionId:'a'}, 3), null)
  assert.equal(await step({'openai/session':'one',threadId:'one'}, 4), null)
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  assert.equal(await step({threadId:'one',sessionId:'b'}, 5), 2)
  assert.equal(await step({'openai/session':'one',threadId:'two'}, 6), 4)
  assert.equal(await step({threadId:'two'}, 7), 3)
  assert.equal(await step({threadId:''}, 8), 1)
})

test('Workers of one ChatGPT conversation keep their progress apart, also after a context is shortened', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const a = await c.add('reader', [])
  const step = async (windowId: unknown, value: number) => {
    const script = 'const prior=load("step");store("step",'+value+');return prior'
    const r = await c.rpc('tools/call', { name:'pc_code', arguments:{ agent:a.agent, script },
      _meta:{ 'openai/session':'conversation', ...(windowId !== undefined && { windowId }) } })
    assert.equal(r.isError, false)
    return JSON.parse(r.content[0].text).value
  }
  assert.equal(await step('worker-a:0', 1), null)
  assert.equal(await step('worker-b:0', 2), null)
  assert.equal(await step('worker-a:1', 3), 1)
  assert.equal(await step('worker-b:0', 4), 2)
  assert.equal(await step('x'.repeat(600) + ':3', 5), null)
  // Without a usable window the conversation is all there is.
  for (const [i, none] of [undefined, '', 7].entries()) assert.equal(await step(none, 10+i), i ? 9+i : null)
  const rows = readFileSync(join(f.home, 'agents', c.connection, a.agent, 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(new Set(rows.map(r => r.caller)).size, 4)
  // Madang marks its workers the same way (threadMark in its src/dot/activity.mts), so this value must not change on one side alone.
  assert.deepEqual(rows.map(r => r.mark), ['fc1a4fda6dc1', 'beaea4bbaa98', 'fc1a4fda6dc1', 'beaea4bbaa98', 'a9d850334588', undefined, undefined, undefined])
})

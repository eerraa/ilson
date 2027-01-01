import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { jobOutputs } from '../../src/worker/job-outputs.ts'
import { node } from '../worker/fixture.ts'
import { engine, read, until } from './fixture.ts'

test('direct MCP errors retain text, error flag and a bounded copy of the same public fields', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('reader', [])
  const raw = (name: string, args: object) => c.rpc('tools/call', { name, arguments: { agent: a.agent, ...args } })
  for (const [name, args, code] of [
    ['pc_read', { path: 'missing.txt' }, 'not_found'],
    ['pc_job', { review: true }, 'denied'],
    ['pc_code', { script: 'throw Error("한글")' }, 'script_error'],
  ] as const) {
    const r = await raw(name, args)
    assert.equal(r.isError, true)
    assert.equal(r.structuredContent.error.code, code)
    assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text))
  }
  const large = await raw('pc_code', { script: 'text("가".repeat(2000));throw Error("stop")' })
  assert.equal(large.isError, true)
  assert.ok(Buffer.byteLength(large.content[0].text) > 4096)
  assert.equal(large.structuredContent, undefined)
  const good = await raw('pc_read', read)
  assert.equal(good.isError, false)
  assert.equal(good.structuredContent, undefined)
})

test('a worker lost mid-command is distinguishable by op, id, list, review and script', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('author')
  const args = node('once', "require('fs').appendFileSync('count','x');setTimeout(()=>{},30000)")
  const pending = c.rpc('tools/call', { name: 'pc_exec', arguments: { agent: a.agent, ...args } })
  const file = join(f.project, 'count')
  await until(() => existsSync(file) && readFileSync(file, 'utf8') === 'x')
  const live = await a.ok('pc_job', { op: 'once' })
  assert.equal(live.status, 'running')
  assert.equal(live.interrupted, undefined)
  const w = a.worker()!
  w.child.kill()
  await w.closed
  const failed = await pending
  assert.equal(failed.isError, true)
  assert.deepEqual(failed.structuredContent, JSON.parse(failed.content[0].text))
  assert.equal(failed.structuredContent.error.code, 'worker_lost')
  for (const args of [{ op: 'once' }, { job: live.job }, {}, { review: true }]) {
    const reply = await a.ok('pc_job', args)
    jobOutputs.pc_job.parse(reply)
    const r = reply.review?.[0] ?? reply.jobs?.[0] ?? reply
    assert.deepEqual([r.job, r.status, r.interrupted, r.code], [live.job, 'unknown', true, undefined])
  }
  const script = await a.ok('pc_code', { script: 'await tools.pc_job({op:"once"})' })
  assert.deepEqual(script.calls[0].command, { status: 'unknown', interrupted: true })
  await a.error('pc_exec', args, 'unknown_outcome')
  assert.equal(readFileSync(file, 'utf8'), 'x')
})

test('an untracked nonzero exit survives a script exception and remains in review', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  const run = (op: string, code: number) => 'await tools.pc_exec(' + JSON.stringify(node(op, 'process.exit(' + code + ')')) + ')'
  const ok = await a.ok('pc_code', { script: run('pass', 0) })
  assert.deepEqual(ok.calls[0].command, { status: 'exited', exitCode: 0 })
  const result = await a.call('pc_code', { script: run('fail', 7) + ';throw Error("stop")' })
  assert.equal(result.error.code, 'script_error')
  assert.equal(result.calls[0].code, 'ok')
  assert.deepEqual(result.calls[0].command, { status: 'exited', exitCode: 7 })
  const { review } = await a.ok('pc_job', { review: true })
  assert.deepEqual(review.map((r: any) => [r.op, r.code, r.interrupted]), [['fail', 7, undefined]])
})

test('an optional command summary never displaces the original script result or operation', async t => {
  const f = await engine(t, { answerBytes: 320 })
  const a = await (await f.connect()).add('author')
  const run = 'await tools.pc_exec(' + JSON.stringify(node('once', 'process.exit(7)')) + ')'
  const reply = await a.ok('pc_code', { script: run + ';return "x".repeat(197)' })
  assert.equal(reply.calls[0].op, 'once')
  assert.equal(reply.calls[0].command, undefined)
  assert.equal(reply.commandsOmitted, true)
  assert.equal(reply.value, 'x'.repeat(197))
  assert.equal((await a.ok('pc_job', { op: 'once' })).code, 7)
})

test('a small script reply prioritizes a failed exit over a successful exit', async t => {
  const f = await engine(t, { answerBytes: 405 })
  const a = await (await f.connect()).add('author')
  const run = (op: string, code: number) => 'await tools.pc_exec(' + JSON.stringify(node(op, 'process.exit(' + code + ')')) + ');'
  const reply = await a.ok('pc_code', { script: run('one', 0) + run('two', 7) + 'return "x".repeat(190)' })
  assert.equal(reply.commandsOmitted, true)
  assert.equal(reply.calls[0].command, undefined)
  assert.deepEqual(reply.calls[1].command, { status: 'exited', exitCode: 7 })
  assert.equal(reply.value, 'x'.repeat(190))
})

test('an interrupted nested command retains its op and a queryable unknown outcome', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('author')
  const req = node('nested', "require('fs').appendFileSync('count','x');setTimeout(()=>{},30000)")
  const script = 'return await tools.pc_exec(' + JSON.stringify(req) + ')'
  const pending = c.rpc('tools/call', { name: 'pc_code', arguments: { agent: a.agent, script } })
  const file = join(f.project, 'count')
  await until(() => existsSync(file) && readFileSync(file, 'utf8') === 'x')
  const w = a.worker()!
  w.child.kill()
  await w.closed
  const lost = await pending
  assert.equal(lost.isError, true)
  assert.deepEqual(lost.structuredContent, JSON.parse(lost.content[0].text))
  const [receipt] = lost.structuredContent.calls
  assert.deepEqual([receipt.op, receipt.code], ['nested', 'worker_lost'])
  assert.equal((await a.ok('pc_job', { op: 'nested' })).interrupted, true)
  await a.error('pc_exec', req, 'unknown_outcome')
  assert.equal(readFileSync(file, 'utf8'), 'x')
})

test('a long untracked failure keeps its job ID and does not block the separate edit history', async t => {
  const f = await engine(t, { answerBytes: 256 })
  const a = await (await f.connect()).add('author')
  await a.ok('pc_write', { op: 'save', mode: 'create', path: 'out', content: 'ok' })
  const older = await a.ok('pc_exec', node('earlier', 'process.exit(1)'))
  const job = await a.ok('pc_exec', node('x'.repeat(160), 'process.exit(7)'))
  const { error } = await a.call('pc_job', { review: true })
  assert.equal(error.code, 'too_large')
  assert.equal(error.job, job.job)
  assert.equal((await a.ok('pc_job', { job: error.job })).code, 7)
  assert.equal((await a.ok('pc_job', { edits: true })).edits[0].op, 'save')
  const { error: listed } = await a.call('pc_job', {})
  assert.equal(listed.job, job.job)
  assert.equal(listed.nextCursor, error.nextCursor) // both skip the same reservation
  assert.equal((await a.ok('pc_job', { cursor: listed.nextCursor })).jobs[0].job, older.job)
  assert.ok(error.nextCursor > 0)
  const next = await a.ok('pc_job', { review: true, cursor: error.nextCursor })
  assert.deepEqual([next.review[0].job, next.review[0].code], [older.job, 1])
})

test('oversized edits advance both histories past one reservation at a time', async t => {
  const f = await engine(t, { answerBytes: 256 })
  const a = await (await f.connect()).add('author')
  const save = (path: string, op = path) => a.ok('pc_write', { op, mode: 'create', path, content: 'ok' })
  await save('old')
  const long = 'x'.repeat(180)
  await save('one', long)
  await save('two', long + '2')
  const single = await a.call('pc_job', { edits: true, op: long })
  assert.equal(single.error.code, 'too_large')
  assert.equal(single.error.nextCursor, undefined)
  for (const view of ['edits', 'review']) {
    const { error: first } = await a.call('pc_job', { [view]: true })
    assert.equal(first.code, 'too_large')
    assert.ok(first.nextCursor > 0)
    if (view === 'review') await save(view)
    const { error: second } = await a.call('pc_job', { [view]: true, cursor: first.nextCursor })
    assert.equal(second.code, 'too_large')
    assert.ok(second.nextCursor > 0 && second.nextCursor < first.nextCursor)
    const last = await a.ok('pc_job', { [view]: true, cursor: second.nextCursor })
    assert.deepEqual(last[view].map((r: any) => r.op), ['old'])
    assert.equal(last.nextCursor, null)
  }
})

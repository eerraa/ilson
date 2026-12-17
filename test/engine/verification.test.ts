import assert from 'node:assert/strict'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { jobOutputs } from '../../src/worker/job-outputs.ts'
import { hash } from '../../src/worker/protocol.ts'
import { fixture, limits, node } from '../worker/fixture.ts'
import { engine } from './fixture.ts'

const path = 'test.txt'
const verification = `
  import { readFileSync, appendFileSync } from 'node:fs'
  appendFileSync('runs', 'x')
  process.exitCode = readFileSync('test.txt','utf8') === 'original' ? 0 : 1
`

test('tracked named tests keep the original receipt, compare the current files and require fresh ops for retests', async t => {
  const f = await engine(t)
  const rights = ['--write', '--commands', 'named']
  const c = await f.connect(rights)
  await f.run('program', 'set', c.connection, 'verify', '--', process.execPath, 'verify.mjs')
  const a = await c.add('writer', [...rights, '--program', 'verify'])
  writeFileSync(join(f.project, 'verify.mjs'), verification)
  const start = { program: 'verify', args: [], op: 'initial', track: [path, 'verify.mjs'] }
  const first = await a.ok('pc_exec', start)
  assert.equal(first.code, 0)
  assert.deepEqual(first.inputs, { state: 'match', files: [
    { path, version: hash('original'), state: 'match' },
    { path: 'verify.mjs', version: hash(verification), state: 'match' },
  ] })
  jobOutputs.pc_exec.parse(first)
  const db = new DatabaseSync(join(a.state, 'journal.db'), { readOnly: true })
  try {
    // A pre-tracking worker returns the stored outcome directly.
    const row = db.prepare('SELECT outcome FROM operations WHERE job=?').get(first.job)
    assert.doesNotMatch(String(row!.outcome), /stamp|track|verify\.mjs|test\.txt/)
  } finally { db.close() }
  await a.error('pc_exec', { ...start, track: [path] }, 'invalid')
  await a.error('pc_exec', { ...start, track: undefined }, 'invalid')
  await a.ok('pc_edit', { path, base: hash('original'), op: 'change', edits: [{ old: 'original', new: 'broken' }] })
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  unlinkSync(join(a.state, first.job + '.out'))
  const replay = await a.ok('pc_exec', start)
  assert.equal(replay.code, 0)
  assert.equal(replay.job, first.job)
  assert.equal(replay.outputRemoved, true)
  assert.equal(replay.inputs.state, 'changed')
  assert.equal(replay.inputs.files[0].version, hash('original'))
  assert.equal(replay.inputs.files[1].state, 'match')
  const again = await a.ok('pc_job', { op: start.op })
  jobOutputs.pc_job.parse(again)
  assert.deepEqual(again, replay)
  const fresh = await a.ok('pc_exec', { ...start, op: 'after' })
  assert.equal(fresh.code, 1)
  assert.equal(fresh.inputs.state, 'match')
  assert.equal(fresh.inputs.files[0].version, hash('broken'))
  assert.equal(readFileSync(join(f.project, 'runs'), 'utf8'), 'xx')
  const list = await a.ok('pc_job', {})
  jobOutputs.pc_job.parse(list)
  assert.doesNotMatch(JSON.stringify(list), /verify\.mjs|stamp|tracked/)
  unlinkSync(join(f.project, 'verify.mjs'))
  assert.equal((await a.ok('pc_job', { job: fresh.job })).inputs.state, 'unknown')
})

test('a temporary rewrite and restoration during a passing command leaves a changed stamp', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  const cmd = { ...node('restore', `
    const fs = require('node:fs')
    const original = fs.readFileSync('test.txt')
    fs.writeFileSync('test.txt','temporary')
    fs.writeFileSync('test.txt',original)
  `), track: [path] }
  const done = await a.ok('pc_exec', cmd)
  assert.equal(done.code, 0)
  assert.equal(done.inputs.state, 'changed')
  assert.equal(done.inputs.files[0].version, (await a.ok('pc_read', { path })).version)
  assert.equal((await a.ok('pc_job', { job: done.job })).inputs.state, 'changed')
  const removed = await a.ok('pc_exec', { ...node('remove', 'require("node:fs").unlinkSync("test.txt")'), track: [path] })
  assert.equal(removed.code, 0)
  assert.equal(removed.inputs.state, 'unknown')
  writeFileSync(join(f.project, path), 'original')
  assert.equal((await a.ok('pc_job', { op: 'remove' })).inputs.state, 'unknown')
})

test('tracked inputs respect file limits and permissions before launch, including script calls', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('runner')
  const reader = await c.add('reader', [])
  const cmd = node('run', 'console.log("ok")')
  await reader.error('pc_exec', { ...cmd, track: ['missing'] }, 'denied')
  await reader.error('pc_job', { edits: true }, 'denied')
  await a.error('pc_exec', { ...cmd, track: ['../private'] }, 'refused_path')
  await a.error('pc_exec', { ...cmd, track: ['missing'] }, 'not_found')
  await a.error('pc_exec', { ...cmd, track: [] }, 'invalid')
  await a.error('pc_exec', { ...cmd, track: Array(17).fill(path) }, 'invalid')
  writeFileSync(join(f.project, 'blob'), Buffer.alloc(16 * 1024 * 1024, 65))
  await a.error('pc_exec', { ...cmd, track: [path, 'blob'] }, 'too_large')
  assert.deepEqual((await a.ok('pc_job', {})).jobs, [])
  const start = { ...cmd, track: [path], waitSeconds: 0 }
  const { value } = await a.ok('pc_code', { script: `
    const sent = await tools.pc_exec(${JSON.stringify(start)})
    return await tools.pc_job({ job: sent.job, waitSeconds: 10 })
  ` })
  assert.equal(value.code, 0)
  assert.equal(value.inputs.state, 'match')
  assert.equal(value.output.trim(), 'ok')
  jobOutputs.pc_job.parse(value)
  const untracked = await a.ok('pc_exec', node('old', ''))
  assert.ok(!('inputs' in untracked))
})

test('recover committed edits after a script exception and restart without command permission or script state', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('author', ['--write'])
  const b = await c.add('other', ['--write'])
  const change = { path, op: 'first', base: hash('original'), edits: [{ old: 'original', new: 'saved' }] }
  await a.ok('pc_code', { script: 'store("step","before")' })
  await a.error('pc_code', { script: `
    const file = await tools.pc_edit(${JSON.stringify(change)})
    if (file.error) return file
    store('step','after')
    throw new Error('interrupted')
  ` }, 'script_error')
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  const { value } = await a.ok('pc_code', { script: 'return [load("step"),await tools.pc_job({edits:true})]' })
  assert.equal(value[0], 'before')
  const expected = { edits: [{ op: 'first', path, status: 'saved', version: hash('saved') }], nextCursor: null }
  assert.deepEqual(value[1], expected)
  jobOutputs.pc_job.parse(value[1])
  assert.deepEqual(await a.ok('pc_job', { edits: true, op: 'first' }), expected)
  assert.deepEqual((await b.ok('pc_job', { edits: true })).edits, [])
  await a.error('pc_job', {}, 'denied')
  await a.error('pc_job', { edits: true, op: 'first', cancel: true }, 'invalid')
  await a.error('pc_job', { edits: true, op: 'first', cursor: 1 }, 'invalid')
  await a.error('pc_job', { edits: true, job: 'bad' }, 'invalid')
  assert.equal((await a.ok('pc_edit', change)).version, hash('saved'))
  assert.deepEqual(await a.ok('pc_job', { edits: true }), expected)
})

test('two preflights followed by a conflict leave only the actual publication in edit history', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  const plan = ['a.txt', 'b.txt'].map(path => ({ path, base: hash('old'), op: path, edits: [{ old: 'old', new: 'new' }] }))
  for (const edit of plan) {
    writeFileSync(join(f.project, edit.path), 'old')
    assert.equal((await a.ok('pc_edit', { ...edit, check: true })).checked, true)
  }
  assert.deepEqual((await a.ok('pc_job', { edits: true })).edits, [])
  await a.ok('pc_edit', plan[0]!)
  writeFileSync(join(f.project, 'b.txt'), 'concurrent')
  await a.error('pc_edit', plan[1]!, 'changed')
  assert.deepEqual((await a.ok('pc_job', { edits: true })).edits,
    [{ op: 'a.txt', path: 'a.txt', status: 'saved', version: hash('new') }])
  assert.equal(readFileSync(join(f.project, 'b.txt'), 'utf8'), 'concurrent')
})

test('an interrupted reservation changes from pending to unknown and cannot be repeated', async t => {
  const { start } = fixture(t)
  const w = await start()
  const permit = Promise.withResolvers<void>()
  w.controls.permit = () => { permit.resolve(); return undefined }
  const create = { op: 'one', path, mode: 'create', content: 'new' }
  const request = w.call('pc_write', create)
  await permit.promise
  const query = { edits: true, op: 'one' }
  assert.deepEqual((await w.ok('pc_job', query)).edits, [{ op: 'one', path, status: 'pending' }])
  await w.stop()
  assert.equal((await request).error.code, 'lost')
  const resumed = await start()
  assert.deepEqual((await resumed.ok('pc_job', query)).edits, [{ op: 'one', path, status: 'unknown' }])
  await resumed.error('pc_write', create, 'unknown_outcome')
})

test('small tracked receipts preserve output pagination, code and current state', async t => {
  const f = await engine(t, { answerBytes: 512 })
  const a = await (await f.connect()).add('author')
  const output = 'x'.repeat(1500)
  const args = { ...node('tracked', 'process.stdout.write("x".repeat(1500))'), track: [path, 'stall.txt'] }
  let page = await a.ok('pc_exec', args)
  let content = ''
  assert.ok(page.more)
  while (true) {
    jobOutputs.pc_job.parse(page)
    assert.deepEqual(page.inputs, { state: 'match' })
    assert.equal(typeof page.output, 'string')
    assert.ok(page.nextCursor > content.length)
    assert.equal(page.code, 0)
    content += page.output
    if (!page.more) break
    page = await a.ok('pc_job', { op: args.op, cursor: page.nextCursor })
  }
  assert.equal(content, output)
})

test('a legacy journal keeps existing replays and pages new writes across intervening saves', async t => {
  const { start, stateDir } = fixture(t)
  const old = await start()
  const create = (path: string) => ({ path, mode: 'create', content: 'data', op: path })
  const original = await old.ok('pc_write', create('legacy'))
  await old.stop()
  const db = new DatabaseSync(join(stateDir, 'journal.db'))
  try { db.exec('ALTER TABLE operations DROP COLUMN file_path; ALTER TABLE operations DROP COLUMN tracked') } finally { db.close() }
  const w = await start()
  assert.deepEqual(await w.ok('pc_write', create('legacy')), original)
  assert.deepEqual((await w.ok('pc_job', { edits: true })).edits, [])
  for (const file of ['first', 'second', 'third']) await w.ok('pc_write', create(file))
  await w.stop()
  const small = await start({ limits: { ...limits, answerBytes: 240 } })
  const page = await small.ok('pc_job', { edits: true })
  assert.deepEqual(page.edits.map((r: any) => r.path), ['third'])
  await small.ok('pc_write', create('fourth'))
  const next = await small.ok('pc_job', { edits: true, cursor: page.nextCursor })
  assert.deepEqual(next.edits.map((r: any) => r.path), ['second'])
  const last = await small.ok('pc_job', { edits: true, cursor: next.nextCursor })
  assert.deepEqual(last.edits.map((r: any) => r.path), ['first'])
  assert.equal(last.nextCursor, null)
})

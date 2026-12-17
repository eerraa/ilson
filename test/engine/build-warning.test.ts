import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { jobOutputs } from '../../src/worker/job-outputs.ts'
import { fixture, limits, node } from '../worker/fixture.ts'

const copy = "require('node:fs').copyFileSync('source','dist/x')"
const build = { ...node('build', copy), track: ['source'], produces: ['dist/x'] }
const check = { ...node('check', "process.exitCode = require('node:fs').readFileSync('dist/x','utf8') === 'ok' ? 0 : 1"),
  track: ['test', 'dist\\x'] }

async function project(t: import('node:test').TestContext) {
  const f = fixture(t)
  const set = (path: string, text: string) => writeFileSync(join(f.root, path), text)
  mkdirSync(join(f.root, 'dist'))
  set('source', 'ok')
  set('test', 'unchanged')
  const start = () => f.start({ commands: 'all' })
  return { ...f, restart: f.start, start, set, w: await start() }
}

test('a green test flags a stale producer even when the source was not a test input', async t => {
  const { w, set } = await project(t)
  await w.ok('pc_exec', build)
  const clean = await w.ok('pc_exec', check)
  assert.equal(clean.inputs.buildWarning, undefined)
  set('source', 'broken')
  const old = await w.ok('pc_job', { job: clean.job })
  assert.equal(old.inputs.buildWarning, 'changed')
  const stale = await w.ok('pc_exec', { ...check, op: 'green' })
  jobOutputs.pc_exec.parse(stale)
  assert.deepEqual([stale.code, stale.inputs.state, stale.inputs.buildWarning], [0, 'match', 'changed'])
  assert.doesNotMatch(JSON.stringify(stale), /source|stamp|producer|fingerprint/)
  await w.ok('pc_exec', { ...build, op: 'new-build' })
  const red = await w.ok('pc_exec', { ...check, op: 'red' })
  assert.equal(red.code, 1)
  assert.equal(red.inputs.buildWarning, undefined)
  const history = await w.ok('pc_job', { review: true })
  jobOutputs.pc_job.parse(history)
  assert.equal(history.review.find((r: any) => r.op === 'green').inputs.buildWarning, 'changed')
})

test('failed and unchanged builds supersede older matches, unrelated files do not inherit warnings', async t => {
  const { w, set } = await project(t)
  await w.ok('pc_exec', build)
  await w.ok('pc_exec', { ...build, ...node('noop', 'void 0') })
  assert.equal((await w.ok('pc_exec', check)).inputs.buildWarning, 'unknown')
  await w.ok('pc_exec', { ...build, ...node('failed', copy + ';process.exitCode=1') })
  assert.equal((await w.ok('pc_exec', { ...check, op: 'test2' })).inputs.buildWarning, 'unknown')
  set('unrelated', 'hello')
  const plain = await w.ok('pc_exec', { ...node('plain', 'void 0'), track: ['unrelated'] })
  assert.equal(plain.inputs.buildWarning, undefined)
})

test('a killed worker leaves start evidence, unknown outputs and a non-repeatable operation', async t => {
  const { w, root, start } = await project(t)
  await w.ok('pc_exec', build)
  const request = { ...build, ...node('lost', copy + ";require('fs').writeFileSync('ready','yes');setTimeout(()=>{},30000)"),
    waitSeconds: 0, produces: ['dist/x', 'dist/y'] }
  const job = await w.ok('pc_exec', request)
  for (let i = 0; i < 200 && !existsSync(join(root, 'ready')); i++) await wait(25)
  assert.ok(existsSync(join(root, 'ready')))
  await w.stop()
  const next = await start()
  const page = await next.ok('pc_job', { review: true })
  jobOutputs.pc_job.parse(page)
  const [lost] = page.review
  assert.deepEqual([lost.job, lost.status, lost.inputs.state, lost.outputs.state], [job.job, 'unknown', 'unknown', 'unknown'])
  assert.deepEqual(lost.outputs.files, [{ path: 'dist/x', state: 'unknown' }, { path: 'dist/y', state: 'unknown' }])
  assert.equal(lost.inputs.files[0].path, 'source')
  await next.error('pc_exec', request, 'unknown_outcome')
  assert.equal((await next.ok('pc_exec', check)).inputs.buildWarning, 'unknown')
})

test('a compact interrupted job keeps an existing build warning ahead of optional details', async t => {
  const { w, set, restart } = await project(t)
  await w.ok('pc_exec', build)
  set('source', 'broken')
  const job = await w.ok('pc_exec', { ...node('checking', 'setTimeout(()=>{},30000)'), track: ['dist/x'], waitSeconds: 0 })
  assert.equal(job.status, 'running')
  await w.stop()
  const small = await restart({ commands: 'all', limits: { ...limits, answerBytes: 144 } })
  const page = await small.ok('pc_job', { job: job.job })
  assert.equal(page.status, 'unknown')
  assert.equal(page.inputs.buildWarning, 'changed')
  assert.equal(page.job, job.job)
})

test('a failed launch cannot leave a matching writer or an invented success', async t => {
  const { w } = await project(t)
  await w.ok('pc_exec', build)
  await w.error('pc_exec', { ...build, op: 'bad', track: ['not-here'] }, 'not_found')
  assert.equal((await w.ok('pc_exec', check)).inputs.buildWarning, undefined)
  assert.equal((await w.ok('pc_job', { review: true })).review.some((x: any) => x.op === 'bad'), false)
})

test('a compact review retains the operation and warning after a restart', async t => {
  const { w, set, restart } = await project(t)
  await w.ok('pc_exec', build)
  set('source', 'changed')
  await w.ok('pc_exec', check)
  await w.stop()
  const next = await restart({ commands: 'all', limits: { ...limits, answerBytes: 256 } })
  const result = await next.ok('pc_job', { review: true })
  jobOutputs.pc_job.parse(result)
  assert.equal(result.review[0].op, 'check')
  assert.deepEqual(result.review[0].inputs, { state: 'match', buildWarning: 'changed' })
  assert.ok(result.nextCursor)
})

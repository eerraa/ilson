import assert from 'node:assert/strict'
import { truncateSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { jobOutputs } from '../../src/worker/job-outputs.ts'
import { engine, long } from './fixture.ts'

function check(tool: keyof typeof jobOutputs, answer: Record<string, unknown>) {
  assert.deepEqual(jobOutputs[tool].parse(answer), answer)
}

test('script command results distinguish exit codes, cancellation, failed starts and job lists', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('runner')
  const start = { op: 'exit', program: process.execPath, args: ['-e', 'process.exitCode = 7'] }
  const missing = { op: 'missing', program: join(f.project, 'missing.exe'), args: [] }
  const { value } = await a.ok('pc_code', { script: `
    const exit = await tools.pc_exec(${JSON.stringify(start)})
    const failed = await tools.pc_exec(${JSON.stringify(missing)})
    const late = await tools.pc_exec(${JSON.stringify({ ...long('late'), timeoutSeconds: 0.5, waitSeconds: 10 })})
    const live = await tools.pc_exec(${JSON.stringify(long('live'))})
    const cancel = await tools.pc_job({ job: live.job, cancel: true, waitSeconds: 5 })
    return { exit, failed, late, live, cancel, list: await tools.pc_job({}) }
  ` })
  for (const answer of [value.exit, value.failed, value.late, value.live]) check('pc_exec', answer)
  check('pc_job', value.cancel)
  check('pc_job', value.list)
  assert.equal(value.exit.code, 7)
  assert.equal(value.failed.status, 'failed_to_start')
  assert.match(value.failed.note, /missing\.exe does not exist/)
  assert.deepEqual([value.late.status, value.late.output], ['timed_out', ''])
  assert.match(value.late.note, /timeoutSeconds/)
  assert.equal(value.live.status, 'running')
  assert.equal(value.cancel.cancellation, 'ended')
  // The launcher can exit before it confirms the child started.
  assert.ok(['cancelled', 'unknown'].includes(value.cancel.status))
  assert.equal(value.list.jobs.length, 4)
  assert.equal(value.list.nextCursor, null)
  assert.ok(!jobOutputs.pc_exec.safeParse(value.list).success)
})

test('command pages expose byte offsets, tail, dropped range and removed output', async t => {
  const f = await engine(t, { answerBytes: 1024, jobOutputBytes: 4096 })
  const a = await (await f.connect()).add('runner')
  const first = await a.ok('pc_exec', { op: 'large', program: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(8192))'] })
  check('pc_exec', first)
  assert.ok(first.more && first.tail && first.outputTruncated)
  assert.equal(first.droppedRange.end - first.droppedRange.start, 4096)
  const last = await a.ok('pc_job', { op: 'large', cursor: first.tailStart })
  check('pc_job', last)
  assert.equal(last.nextCursor, 8192)
  assert.equal(last.more, false)
  unlinkSync(join(a.state, first.job + '.out'))
  const absent = await a.ok('pc_job', { job: first.job })
  check('pc_job', absent)
  assert.equal(absent.outputRemoved, true)
})

test('bounded receipts preserve job identity even without a page', async t => {
  const f = await engine(t, { answerBytes: 128 })
  const a = await (await f.connect()).add('runner')
  const result = await a.ok('pc_exec', { op: 'short', program: process.execPath, args: ['-e', ''] })
  check('pc_exec', result)
  assert.equal(result.truncated, true)
  assert.equal(result.output, undefined)
  check('pc_job', await a.ok('pc_job', { job: result.job }))
})

test('saved script pages distinguish readable data from output verification failure', async t => {
  const f = await engine(t, { answerBytes: 512 })
  const a = await (await f.connect([])).add('reader', [])
  const { scriptOutput } = await a.ok('pc_code', { script: 'return "x".repeat(2048)' })
  check('pc_job', await a.ok('pc_job', { scriptOutput: '00000000-1111-4222-8333-444444444444' }))
  const first = await a.ok('pc_job', { scriptOutput })
  check('pc_job', first)
  assert.ok(first.more && first.nextCursor > 0)
  truncateSync(join(a.state, scriptOutput + '.script'), 1)
  const lost = await a.ok('pc_job', { scriptOutput, cursor: first.nextCursor })
  check('pc_job', lost)
  assert.ok(lost.outputError && lost.outputTruncated)
})

test('job advice skips a requery only for complete final results', async t => {
  const f = await engine(t)
  const { tools } = await (await f.connect()).rpc('tools/list', {})
  for (const name of ['pc_exec', 'pc_job', 'pc_code']) {
    const text = tools.find((tool: any) => tool.name === name).description
    // A real trial requeried exited results with full output and more:false.
    assert.match(text, /No requery: failed_to_start, or more:false with \(exited with code, timed_out or cancelled\)\. Else check/)
    // Everything else still goes through pc_job first, and unknown, nonzero exits and new ops keep their rules.
    assert.match(text, /check job id via pc_job before a new op/)
    assert.match(text, /Started commands use op regardless of code\. Success only: status exited, code 0/)
    assert.match(text, /failed_to_start: not run, note says why; fix with a new op\. Inspect unknown first\./)
    assert.doesNotMatch(text, /No requery: [^.]*(running|unknown)/)
  }
  const job = tools.find((tool: any) => tool.name === 'pc_job').description
  assert.match(job, /Poll while running even if more is false\. After exit read while more\./)
  assert.match(tools.find((tool: any) => tool.name === 'pc_exec').description, /Missing code is inconclusive/)
  assert.ok(Buffer.byteLength(JSON.stringify({ tools })) <= 21800)
})

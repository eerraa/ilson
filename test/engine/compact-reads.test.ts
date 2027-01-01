import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { compactReadReceipts } from '../../src/worker/script-options.ts'
import { openDatabase } from '../../src/state.ts'
import { size } from '../../src/worker/protocol.ts'
import { engine } from './fixture.ts'

const compact = '// @options: {"compact_reads":true}\n'
const separate = '// @options: {"compact_reads":false}\n'
const pair = 'await Promise.all([1,2].map(() => tools.pc_read({path:"test.txt"})))'

test('only adjacent successes of the same read tool can share a receipt', () => {
  const ok = { tool: 'pc_read', code: 'ok', durationMs: 3 }
  const run = { ...ok, durationMs: 6, count: 2 }
  for (const boundary of [{ ...ok, op: 'keep' }, { ...ok, code: 'deadline' }, { ...ok, code: 'worker_lost' },
    ...['pc_write', 'pc_edit', 'pc_exec', 'pc_job'].map(tool => ({ ...ok, tool }))]) {
    assert.deepEqual(compactReadReceipts([ok, ok, boundary, boundary, ok, ok]), [run, boundary, boundary, run])
  }
  const search = { ...ok, tool: 'pc_grep' }
  assert.deepEqual(compactReadReceipts([ok, ok, search, search, ok, ok]),
    [run, { ...search, durationMs: 6, count: 2 }, run])
  assert.equal(ok.durationMs, 3)
})

test('compact reads are the default, preserve every audit row and can be disabled', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('reader', [])
  const script = `const files = await Promise.all(Array.from({length:32}, () => tools.pc_read({path:"test.txt"})))
    return files.reduce((n, file) => n + file.text.length, 0)`
  const normal = await a.ok('pc_code', { script })
  const off = await a.ok('pc_code', { script: separate + script })
  const on = await a.ok('pc_code', { script: compact + script })
  assert.equal(off.calls.length, 32)
  assert.ok(off.calls.every((r: object) => !('count' in r)))
  assert.equal(normal.value, off.value)
  assert.equal(on.value, off.value)
  const logs = readFileSync(join(a.state, 'log.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.fromScript)
  assert.equal(logs.length, 96)
  for (const [result, start] of [[normal, 0], [on, 64]] as const) {
    const durationMs = logs.slice(start, start + 32).reduce((ms, row) => ms + row.durationMs, 0)
    assert.deepEqual(result.calls, [{ tool: 'pc_read', code: 'ok', count: 32, durationMs }])
  }
  assert.ok(size(normal) < size(off) / 10)
  t.diagnostic(`32 reads, result JSON bytes: ${size(off)} -> ${size(normal)}`)
})

test('partial script failures keep effects, op, failed reads, order and source line', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const script = `${pair}
    await tools.pc_read({path:"absent"})
    for(let i=0;i<2;i++) await tools.pc_glob({pattern:"*.txt"})
    ${pair}
    await tools.pc_write({mode:"create",path:"done",op:"save",content:"yes"})
    ${pair}
    await tools.pc_exec({op:"check",program:${JSON.stringify(process.execPath)},args:["-e","process.exit(7)"]})
    ${pair}
    for(let i=0;i<2;i++) await tools.pc_grep({pattern:"original",path:"test.txt"})
    ${pair}
    text("partial")
    throw Error("stop")`
  const answer = await a.call('pc_code', { script })
  assert.equal(answer.error.code, 'script_error')
  assert.equal(answer.error.line, 12)
  assert.equal(answer.output, 'partial')
  assert.equal(readFileSync(join(f.project, 'done'), 'utf8'), 'yes')
  assert.deepEqual(answer.calls.map(({ durationMs, ...rest }: Record<string, unknown>) => rest), [
    { tool: 'pc_read', code: 'ok', count: 2 },
    { tool: 'pc_read', code: 'not_found' },
    { tool: 'pc_glob', code: 'ok', count: 2 },
    { tool: 'pc_read', code: 'ok', count: 2 },
    { tool: 'pc_write', code: 'ok', op: 'save' },
    { tool: 'pc_read', code: 'ok', count: 2 },
    { tool: 'pc_exec', code: 'ok', op: 'check', command: { status: 'exited', exitCode: 7 } },
    { tool: 'pc_read', code: 'ok', count: 2 },
    { tool: 'pc_grep', code: 'ok', count: 2 },
    { tool: 'pc_read', code: 'ok', count: 2 },
  ])
})

test('Pi options, response limits and validation still apply with compact_reads', async t => {
  const f = await engine(t, { answerBytes: 512 })
  const a = await (await f.connect([])).add('reader', [])
  for (const options of ['{"compact_reads":1}', '{"compact_reads":true,"other":1}',
    '{"compact_reads":true,"timeout_ms":0}', '{"compact_reads":true,"max_output_tokens":-1}']) {
    await a.error('pc_code', { script: '// @options: ' + options + '\nreturn 1' }, 'invalid')
  }
  await a.error('pc_code', { script: 'return 1\n' + compact }, 'invalid')
  const result = await a.ok('pc_code', {
    script: '  // @options: {"compact_reads":true,"max_output_tokens":8,"timeout_ms":10000}\r\n' +
      pair + ';return "a".repeat(150)',
  })
  assert.equal(result.calls[0].count, 2)
  assert.ok(result.truncated && result.scriptOutput && size(result) <= 512)
  const page = await a.ok('pc_job', { scriptOutput: result.scriptOutput })
  assert.equal(JSON.parse(page.output).value, 'a'.repeat(150))
  // Worst-case receipts are reserved before the outcomes are known.
  const many = 'for(let i=0;i<20;i++) await tools.pc_read({path:"test.txt"})'
  const full = await a.call('pc_code', { script: separate + many })
  const small = await a.call('pc_code', { script: many })
  assert.equal(full.error.code, 'too_large')
  assert.equal(small.error.code, 'too_large')
  assert.equal(small.calls[0].count, full.calls.length)
  assert.ok(size(small) <= 512)
})

test('grant loss conceals even compact receipts and preserves effect classification', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const db = openDatabase()
  try {
    for (const agent of ['reader', 'writer']) {
      const a = await c.add(agent)
      await a.ok('pc_read', { path: 'test.txt' })
      a.worker()!.child.stdout.prependListener('data', chunk => {
        if (chunk.toString().includes('"t":"result"')) db.prepare('UPDATE grants SET ended=1 WHERE agent=?').run(agent)
      })
      const change = 'await tools.pc_write({mode:"create",op:"save",path:"file",content:"written"})'
      const reply = await a.call('pc_code', { script: compact + pair + ';' + (agent === 'writer' ? change : '') })
      assert.deepEqual(Object.keys(reply), ['error'])
      assert.equal(reply.error.code, agent === 'writer' ? 'withheld' : 'denied')
    }
    assert.equal(readFileSync(join(f.project, 'file'), 'utf8'), 'written')
  } finally { db.close() }
})

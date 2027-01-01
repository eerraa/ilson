import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { Tool } from '../../src/core/agents.ts'
import { checkEvidence } from '../../src/harness/pi-ilson.ts'
import { projectAnswer } from '../../src/runtime/answer.ts'
import { engine } from './fixture.ts'

type Fields = Record<string, unknown>
function show(tool: Tool, original: Fields) {
  const before = structuredClone(original)
  const result = projectAnswer(tool, original)
  assert.deepEqual(original, before, 'projection mutated ' + tool)
  return result
}
function expand(matches: Fields[]) {
  return matches.flatMap(({ path, hits, ...rest }) =>
    Array.isArray(hits) ? hits.map(hit => ({ path, ...hit })) : [{ path, ...rest }])
}

test('grep groups only consecutive hits on this page and never increases UTF-8 JSON size', () => {
  const a = '한글/escaped"name.txt'
  const matches = [
    { path: a, line: 1, text: 'first', before: ['head'], after: ['next'], contextTruncated: true },
    { path: a, line: 2, text: 'clip', truncated: true },
    { path: 'other.txt', line: 3, text: '' },
    { path: a, line: 4, text: 'same path, later run' },
  ]
  const skippedLines = [{ path: a, line: 6 }]
  const page = { matches, linesCut: 1, skippedLines, incomplete: true, nextCursor: null, stopReason: 'end' }
  const shown = show('pc_grep', page)
  assert.deepEqual(shown, { matches: [
    { path: a, hits: [{ line: 1, text: 'first', before: ['head'], after: ['next'], contextTruncated: true },
      { line: 2, text: 'clip', truncated: true }] }, matches[2], matches[3],
  ], skippedLines, incomplete: true, nextCursor: null, stopReason: 'end' })
  assert.deepEqual(expand(shown.matches as Fields[]), matches)
  for (const path of ['', 'x', '😀', '"', '\\', a]) {
    for (const count of [1, 2, 3]) {
      const run = matches.slice(0, count).map(hit => ({ ...hit, path }))
      const alternatives = [run, [{ path, hits: run.map(({ path, ...r }) => r) }]]
      const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
      const actual = show('pc_grep', { matches: run }).matches as Fields[]
      assert.equal(bytes(actual), count === 1 ? bytes(run) : Math.min(...alternatives.map(bytes)))
      assert.deepEqual(expand(actual), run)
    }
  }
  for (const extra of [{}, { linesCut: 3 }, { linesCut: 3, skippedLines }]) {
    const unknownCount = { matches: [], nextCursor: null, stopReason: 'end', ...extra }
    assert.deepEqual(show('pc_grep', unknownCount), unknownCount)
  }
  assert.deepEqual(show('pc_grep', { matches: [], skippedLines: [], linesCut: 0 }), { matches: [], skippedLines: [] })
  const unknown = { matches: [{ path: a, hits: [] }, ...matches], linesCut: 1, skippedLines }
  assert.deepEqual(show('pc_grep', unknown), unknown)
  const future = { matches: matches.map(m => ({ ...m, extra: 'new hit shape' })), linesCut: 1, skippedLines }
  assert.deepEqual(show('pc_grep', future), future)
})

test('unrecognized nested fields and cursors pass through without being regrouped or discarded', () => {
  const path = 'nested/long-name.txt'
  const page = { matches: [1, 2].map(line => ({ path, line, text: 'hit' })), nextCursor: null, stopReason: 'end' }
  const file = { version: 'a'.repeat(64), text: '', partialLine: false, nextCursor: { offset: 4 }, line: 1, endLine: 1, totalLines: 2 }
  assert.deepEqual(show('pc_read', file), file)
  for (const extra of [{ before: [{ line: 1, text: 'structured context' }] }, { after: 'future' },
    { truncated: { bytes: 12 } }, { contextTruncated: 2 }]) {
    const unknown = { ...page, matches: page.matches.map(hit => ({ ...hit, ...extra })) }
    assert.deepEqual(show('pc_grep', unknown), unknown)
  }
  for (const extra of [{ linesCut: 1, skippedLines: [{ path, from: 10, to: 20 }] },
    { linesCut: { range: [1, 2] } }, { nextCursor: { offset: 4 } }]) {
    const unknown = { ...page, ...extra }
    assert.deepEqual(show('pc_grep', unknown), unknown)
  }
  const job = { job: 'job', status: 'exited', code: 0, timeoutSeconds: { soft: 1, hard: 2 },
    elapsedSeconds: 0, totalBytes: 0, keptBytes: 0, droppedBytes: 0 }
  assert.deepEqual(show('pc_exec', job), job)
  const list = { jobs: [{ op: 'run', ...job }], nextCursor: null }
  assert.deepEqual(show('pc_job', list), list)
  const unknownCursor = { jobs: [{ ...job, op: 'run', timeoutSeconds: 4 }], nextCursor: { page: 4 } }
  assert.deepEqual(show('pc_job', unknownCursor), unknownCursor)
})

test('only a whole file page and a detailed edit lose their known defaults', () => {
  const version = '1'.repeat(64)
  const page = { version, line: 2, endLine: 2, totalLines: 2, nextCursor: null, text: '' }
  assert.deepEqual(show('pc_read', { ...page, partialLine: false }), page)
  for (const other of [{ ...page, partialLine: true }, { version, text: '', partialLine: false },
    { entries: [], folder: '.', nextCursor: null, partialLine: false }])
    assert.deepEqual(show('pc_read', other), other)
  const edit = { version, replacements: 1, firstChangedLine: 1, diff: '', earlierRun: true, staleJobs: ['build'] }
  for (const normalized of [false, true]) for (const truncated of [false, true]) for (const bomPreserved of [false, true]) {
    assert.deepEqual(show('pc_edit', { ...edit, normalized, truncated, bomPreserved }),
      { ...edit, ...(truncated && { truncated }), ...(bomPreserved && { bomPreserved }) })
  }
  for (const other of [{ checked: true, firstChangedLine: 2, replacements: 1 },
    { version, truncated: true, earlierRun: true }, { version, diff: '', normalized: false }])
    assert.deepEqual(show('pc_edit', other), other)
  const nested = { value: { ...page, partialLine: false, normalized: false }, calls: [], output: '' }
  assert.deepEqual(show('pc_code', nested), nested)
})

test('single jobs retain page, loss, replay, evidence and receipt-only distinctions', () => {
  const live = { job: 'j', status: 'running', elapsedSeconds: 0, timeoutSeconds: 30, totalBytes: 0,
    droppedBytes: 0, output: '', more: false, nextCursor: 0 }
  for (const tool of ['pc_exec', 'pc_job'] as const) {
    assert.deepEqual(show(tool, { ...live, keptBytes: 0 }), live)
    const { timeoutSeconds, ...done } = { ...live, status: 'exited', code: 0, shell: 'bash', shellVersion: null,
      earlierRun: true, inputs: { state: 'match' }, outputs: { state: 'unknown' } }
    assert.deepEqual(show(tool, { ...done, timeoutSeconds, keptBytes: 0 }), done)
    const lost = { ...live, status: 'timed_out', totalBytes: 8, droppedBytes: 8, keptBytes: 0,
      outputTruncated: true, droppedRange: { start: 0, end: 8 }, outputError: 'unavailable' }
    assert.deepEqual(show(tool, lost), lost)
    for (const row of [
      { job: 'j', status: 'exited', truncated: true, earlierRun: true },
      { job: 'j', status: 'exited', timeoutSeconds: 30, outputRemoved: true },
      { ...live, status: 'cancelled', keptBytes: 1 }, { job: 'j', status: 'unknown', interrupted: true, keptBytes: 0 },
      { ...live, status: 'new status', keptBytes: 0 }, { status: 'exited', code: 0, timeoutSeconds: 30 },
    ]) assert.deepEqual(show(tool, row), row)
  }
  for (const other of [{ scriptOutput: 's', output: '', more: false, nextCursor: 0 },
    { review: [{ op: 'x', job: 'j', status: 'exited', code: 0 }], nextCursor: null }, { edits: [], nextCursor: null }])
    assert.deepEqual(show('pc_job', other), other)
})

test('only exited list rows with a code lose timing and shell details; failed starts retain their diagnosis', () => {
  const fields = { job: 'j', op: 'o', status: 'exited', code: 7, totalBytes: 12, droppedBytes: 0 }
  const details = { shell: 'bash', shellVersion: '1', elapsedSeconds: 0, timeoutSeconds: 3 }
  const allDropped = { ...fields, droppedBytes: 12, keptBytes: 0, outputTruncated: true }
  const others = [
    { job: 'failed', op: 'start', status: 'failed_to_start', note: 'cannot start', ...details },
    { job: 'running', op: 'run', status: 'running', ...details, totalBytes: 0, keptBytes: 0, droppedBytes: 0 },
    { job: 'unknown', op: 'old', status: 'exited', ...details },
  ]
  const jobs = [{ ...fields, ...details, keptBytes: 12 }, ...others, { ...allDropped, ...details }]
  assert.deepEqual(show('pc_job', { jobs, nextCursor: null }), { jobs: [fields, ...others, allDropped], nextCursor: null })
  const future = { jobs: [null, ...jobs], nextCursor: 5 }
  assert.deepEqual(show('pc_job', future), future)
})

test('direct and scripted replays read the same stored receipts, without rerunning the edit or command', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('replay')
  const path = 'test.txt'
  const read = await a.ok('pc_read', { path })
  assert.ok(!('partialLine' in read))
  const edit = { op: 'edit', path, base: read.version, edits: [{ old: 'original', new: 'once' }] }
  const exec = { op: 'run', program: process.execPath,
    args: ['-e', "require('node:fs').appendFileSync('runs','x')"], track: [path] }
  const edited = await a.ok('pc_edit', edit)
  const command = await a.ok('pc_exec', exec)
  const directEdit = await a.ok('pc_edit', edit), directExec = await a.ok('pc_exec', exec)
  const { value } = await a.ok('pc_code', { script: `
    return { edit: await tools.pc_edit(${JSON.stringify(edit)}), exec: await tools.pc_exec(${JSON.stringify(exec)}),
      read: await tools.pc_read({path:"test.txt"}), list: await tools.pc_job({}), job: await tools.pc_job({op:"run"}) }` })
  assert.deepEqual([value.edit.normalized, value.edit.bomPreserved, value.edit.truncated, value.read.partialLine],
    [true, false, false, false])
  assert.equal(value.exec.keptBytes, 0)
  assert.ok(value.exec.timeoutSeconds > 0)
  assert.ok(value.list.jobs[0].elapsedSeconds >= 0 && value.list.jobs[0].timeoutSeconds > 0)
  assert.deepEqual([value.edit.earlierRun, value.exec.earlierRun], [true, true])
  assert.deepEqual(directEdit, { ...edited, earlierRun: true })
  assert.deepEqual(directExec, { ...command, earlierRun: true })
  assert.deepEqual(directEdit, projectAnswer('pc_edit', value.edit))
  assert.deepEqual(directExec, projectAnswer('pc_exec', value.exec))
  const directList = await a.ok('pc_job', {})
  assert.ok(!('elapsedSeconds' in directList.jobs[0]) && !('keptBytes' in directList.jobs[0]))
  assert.deepEqual(directList, projectAnswer('pc_job', value.list))
  const compact = await a.ok('pc_job', { op: exec.op })
  assert.ok(value.job.timeoutSeconds > 0 && !('timeoutSeconds' in compact) && !('keptBytes' in compact))
  const evidence = (row: object) => checkEvidence(async () => ({
    content: [{ type: 'text', text: JSON.stringify(row) }],
  }), a.agent, exec.op, command.job, exec.track)
  const prior = await evidence(value.job)
  assert.equal(prior.status, 'passed')
  assert.deepEqual(await evidence(compact), prior)
  assert.equal(readFileSync(join(f.project, 'runs'), 'utf8'), 'x')
  assert.equal(readFileSync(join(f.project, path), 'utf8'), 'once')
})

test('expanding small direct grep pages reproduces every ordered flat inner hit with clipping and context', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('search', [])
  const files = { 'alpha.notes': ['head', 'needle 1', 'needle ' + 'x'.repeat(5000), 'after', 'needle 3', 'tail'],
    'beta.notes': ['warm', 'needle 4', 'needle 5', 'cool'] }
  for (const [file, lines] of Object.entries(files)) writeFileSync(join(f.project, file), lines.join('\n'))
  const query = { glob: '*.notes', pattern: 'needle', context: 1, limit: 2 }
  const direct: Fields[] = []
  let pages = 0, groups = 0, cursor: string | null = null
  do {
    const page = await a.ok('pc_grep', { ...query, ...(cursor && { cursor }) })
    assert.ok(++pages < 10)
    groups += page.matches.filter((m: Fields) => Array.isArray(m.hits)).length
    direct.push(...expand(page.matches))
    cursor = page.nextCursor
    assert.equal(page.stopReason, cursor === null ? 'end' : 'limit')
  } while (cursor !== null)
  const { value: inner } = await a.ok('pc_code', { script: `
    const query = ${JSON.stringify(query)}, hits = []; let cursor
    do {
      const r = await tools.pc_grep({...query, ...(cursor && {cursor})})
      if (r.error) throw Error(r.error.code)
      hits.push(...r.matches); cursor = r.nextCursor
    } while (cursor !== null)
    return hits` })
  assert.ok(pages >= 3 && groups > 0)
  assert.equal(direct.length, 5)
  assert.deepEqual(new Set(direct.map(hit => hit.path)), new Set(Object.keys(files)))
  assert.ok(direct.some(hit => hit.truncated) && direct.some(hit => hit.contextTruncated))
  assert.ok(direct.some(hit => hit.before && hit.after))
  assert.deepEqual(direct, inner)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readTally } from '../scripts/read-tally.mjs'
import { engine } from './engine/fixture.ts'

const page = { kind: 'page', key: 'file-one', revision: 'original', bytes: 120000, startByte: 0, endByte: 120000,
  line: 1, lines: 1000, totalLines: 1000, stop: 'end', answerBytes: 150000 }
const row = (at, file = page, extra = {}) => ({ time: new Date(at).toISOString(), connection: 'private-connection',
  agent: 'private-agent', caller: 'private-caller', path: 'private-name', tool: 'pc_read', code: 'ok', durationMs: 0, file, ...extra })
const write = (at, revision, extra) => row(at, { kind: 'write', key: page.key, revision }, { tool: 'pc_edit', ...extra })
function logs(t) {
  const home = mkdtempSync(join(tmpdir(), 'ilson-read-tally-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  function save(rows, suffix = '', agent = 'one', fragment = '') {
    const folder = join(home, 'agents', 'test', agent)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'log.jsonl' + suffix), rows.map(r => JSON.stringify(r) + '\n').join('') + fragment)
  }
  return { home, save, tally: (from = 0, until) => readTally(home, from, until) }
}

test('the tally separates path repeats from file pages, orders rotations and never prints log values', t => {
  const { home, save, tally } = logs(t)
  save([row(0), row(10), row(11, null, { tool: 'pc_grep' })], '.2')
  save([row(11), row(12, { ...page, key: 'different-root' }), row(13, { kind: 'folder' })], '.1')
  save([row(14, null, { code: 'not_found' }), row(15, { ...page, stop: 'private-value' }),
    { time: new Date(16).toISOString(), lostRows: 3 }, row(20)], '', 'one', 'bad row\n{"partial"')
  const result = tally(10, 20)
  assert.deepEqual([result.calls, result.reads, result.samePath, result.uninterrupted], [7, 6, 5, 4])
  assert.deepEqual([result.folders, result.failedReads, result.unmeasured, result.skipped, result.lostRows], [1, 1, 1, 2, 3])
  assert.deepEqual([result.fileReads, result.fileRepeats, result.causes.sameRange], [3, 1, 1])
  assert.equal(result.uninterruptedCauses.sameRange, 0)
  assert.equal(result.intervening.oneToFour, 1)
  const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/read-tally.mjs'), ...args], {
    env: { ...process.env, ILSON_HOME: home }, encoding: 'utf8', windowsHide: true,
  })
  const report = run(new Date(10).toISOString(), new Date(20).toISOString())
  assert.equal(report.status, 0)
  assert.deepEqual(JSON.parse(report.stdout), result)
  assert.doesNotMatch(report.stdout + report.stderr, /private|file-one|original|different-root|bad row|partial"/)
  const invalid = run('private-argument')
  assert.equal(invalid.status, 1)
  assert.doesNotMatch(invalid.stderr, /private-argument/)
})

test('only an observed publication of the version read can be credited to this caller or another', t => {
  const { save, tally } = logs(t)
  save([write(0, page.revision), row(0), row(1),
    row(2, null, { tool: 'pc_edit', check: true }), row(3, null, { tool: 'pc_write' }), row(4),
    write(5, 'own', { fromScript: true }), row(6, { ...page, revision: 'own' }),
    row(9, { ...page, revision: 'other' }), row(11, { ...page, revision: 'external' }),
    row(14, { ...page, revision: 'crossed' }, { durationMs: 2 })])
  // The last read was under way when the change was published, and shows it.
  save([write(8, 'other', { connection: 'second', path: 'another-spelling' }),
    write(10, 'intermediate', { caller: 'second' }), write(13, 'crossed', { caller: 'second' })], '', 'two')
  const result = tally()
  assert.deepEqual(result.causes, { otherRange: 0, afterOwnEdit: 1, afterAnotherChange: 2,
    sameRange: 2, firstAnswerCut: 0, unattributedChange: 1 })
  assert.equal(result.fileRepeats, 6)
  assert.equal(result.samePath, 6)
  assert.equal(result.uninterrupted, 4)
  assert.deepEqual(result.uninterruptedCauses, { ...result.causes, afterOwnEdit: 0, sameRange: 1 })
})

test('overlapping calls, ties, spellings and scripts keep the true cause', t => {
  const cause = (rows, others = []) => {
    const { save, tally } = logs(t)
    save(rows, '', 'a'); save(others, '', 'z')
    return tally()
  }
  const changed = { ...page, revision: 'changed' }, other = { caller: 'second' }
  // The writer's log is read after the reader's, and both end in the same millisecond.
  assert.equal(cause([row(900), row(1000, changed)], [write(1000, 'changed', other)]).causes.afterAnotherChange, 1)
  // A later write ends while the read of the earlier one is still under way.
  assert.equal(cause([row(100), write(210, 'changed'), row(250, changed, { durationMs: 30 })],
    [write(240, 'later', other)]).causes.afterOwnEdit, 1)
  // The read before was still under way when the change came.
  assert.deepEqual(cause([row(110), row(200, page, { durationMs: 80 }), row(220, changed)], [write(160, 'changed', other)]).causes,
    { otherRange: 0, afterOwnEdit: 0, afterAnotherChange: 1, sameRange: 1, firstAnswerCut: 0, unattributedChange: 0 })
  assert.equal(cause([row(150, page, { durationMs: 50 }), row(210, changed)], [write(160, 'changed', { ...other, durationMs: 20 })]).causes.afterAnotherChange, 1)
  // Two pages at once, the first one last, then on from the second.
  const part = (startByte, endByte, stop = 'bytes') => ({ ...page, startByte, endByte, stop })
  const pages = cause([row(130, part(40000, 80000), { durationMs: 25 }), row(150, part(0, 40000), { durationMs: 50 }),
    row(210, part(80000, 120000, 'end'), { next: true })])
  assert.deepEqual([pages.causes.firstAnswerCut, pages.uninterruptedCauses.firstAnswerCut], [1, 1])
  // An own edit under another spelling interrupts, the same relative path in another folder is another file.
  assert.equal(cause([row(1, page, { path: 'sub/A.txt' }), write(2, 'changed', { path: 'sub\\a.txt' }), row(3, changed, { path: 'sub/A.txt' })]).uninterrupted, 0)
  assert.equal(cause([row(1)], [row(2, { ...page, key: 'second-root' }, { agent: 'another' })]).samePath, 0)
  assert.equal(cause([row(1, page, { fromScript: true }), row(2, undefined, { tool: 'pc_code', file: undefined }), row(3)]).intervening.none, 1)
  assert.equal(readTally(join(tmpdir(), 'ilson-no-such-home'), 0).calls, 0)
})

test('window marks distinguish callers without a session and aliases keep the separate path counts', t => {
  const { save, tally } = logs(t)
  const a = { caller: undefined, mark: 'one' }, b = { caller: undefined, mark: 'two' }
  save([row(1, page, a), row(2, page, b), row(3, { ...page, startByte: 20 }, { ...a, path: 'other-spelling' }),
    row(4, page, a), write(5, 'changed', b), row(6, { ...page, revision: 'changed' }, a)])
  const result = tally()
  assert.deepEqual([result.fileRepeats, result.samePath, result.uninterrupted], [3, 2, 2])
  assert.deepEqual([result.causes.otherRange, result.causes.afterAnotherChange], [2, 1])
  assert.deepEqual([result.uninterruptedCauses.sameRange, result.uninterruptedCauses.afterAnotherChange], [1, 1])
})

test('only a continuation at a server cut counts, even on a byte boundary inside the same line', t => {
  const { save, tally } = logs(t)
  const first = { ...page, endByte: 40000, stop: 'bytes', lines: 1, partialLine: true, answerBytes: 40300 }
  const rest = { ...first, startByte: 40000, endByte: 80000 }
  const lines = { ...page, endByte: 20000, stop: 'lines', lines: 2000, totalLines: 3000 }
  const end = { ...page, startByte: 20000, line: 2001, lines: 1000, totalLines: 3000 }
  save([
    row(0, first), row(100, rest, { next: true }), row(101, { ...rest, numbered: true }, { next: true }),
    row(2000, lines), row(18000, end), row(20000, lines, { limit: 2000 }), row(21000, end, { next: true }),
    row(30000, lines, { limit: 4000 }), row(34000, end, { offset: 2001 }),
    row(35000, first), row(35001, rest, { durationMs: 2 }),
  ])
  const result = tally()
  assert.equal(result.fileRepeats, 10)
  assert.deepEqual(result.causes, { otherRange: 6, afterOwnEdit: 0, afterAnotherChange: 0,
    sameRange: 1, firstAnswerCut: 3, unattributedChange: 0 })
  assert.deepEqual(result.firstStop, { bytes: 4, lines: 2, requested: 1, end: 3 })
  assert.deepEqual(result.cutContinuations, { bytes: 1, lines: 2, cursor: 1, within10s: 2, partialLine: 1, defaultLinesWithinBudget: 1 })
  assert.deepEqual(result.sameRange, { within10s: 1, numberingChanged: 1 })
  assert.deepEqual(result.uninterruptedCauses, result.causes)
  assert.equal(result.gap.overlap, 1)
  assert.equal(result.bySize.larger, 10)
  assert.equal(result.intervening.none, 10)
})

test('real pages and writes from two windows of a shared grant produce distinct causes', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect(), a = await c.add('shared')
  const path = 'test.txt', lead = 'x\n'.repeat(2000)
  writeFileSync(join(f.project, path), lead + 'A')
  async function call(windowId, name, args) {
    const result = await c.rpc('tools/call', { name, arguments: { agent: a.agent, ...args },
      _meta: { 'openai/session': 'conversation', windowId } })
    assert.ok(!result.isError)
    return JSON.parse(result.content[0].text)
  }
  const one = await call('first:0', 'pc_read', { path })
  const script = `return (await tools.pc_read(${JSON.stringify({ path, cursor: one.nextCursor })})).text`
  assert.equal((await call('first:0', 'pc_code', { script })).value, 'A')
  const tail = { path, offset: 2001 }
  await call('first:1', 'pc_read', tail)
  await call('second:0', 'pc_edit', { op: 'other', path, base: one.version, edits: [{ old: 'A', new: 'B' }] })
  const next = await call('first:1', 'pc_read', tail)
  await call('first:1', 'pc_edit', { op: 'own', path, base: next.version, edits: [{ old: 'B', new: 'C' }] })
  await call('first:1', 'pc_read', tail)
  writeFileSync(join(f.project, path), lead + 'D')
  await call('first:1', 'pc_read', tail)
  const report = readTally(f.home, 0)
  assert.deepEqual([report.fileReads, report.samePath, report.uninterrupted], [6, 5, 4])
  assert.deepEqual(report.causes, { otherRange: 0, afterOwnEdit: 1, afterAnotherChange: 1,
    sameRange: 1, firstAnswerCut: 1, unattributedChange: 1 })
  assert.deepEqual(report.uninterruptedCauses, { ...report.causes, afterOwnEdit: 0 })
  assert.equal(report.cutContinuations.defaultLinesWithinBudget, 1)
  assert.equal(report.cutContinuations.cursor, 1)
})

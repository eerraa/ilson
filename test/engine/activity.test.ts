import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { activity } from '../../src/activity.ts'

test('activity merges rotations, omits private fields and ignores partial writes', t => {
  const root = mkdtempSync(join(tmpdir(), 'activity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.deepEqual(activity(root), { rows: [], skipped: 0 })
  const folder = join(root, 'agents', 'private', 'reader')
  mkdirSync(folder, { recursive: true })
  const line = (n: number, detail: object) => JSON.stringify({
    time: new Date(n), path: 'private', caller: 'private', connection: 'private', ...detail,
  }) + '\n'
  writeFileSync(join(root, 'engine.jsonl.1'), line(1, { event: 'Listening' }) + line(3, { event: 'private' }))
  writeFileSync(join(folder, 'log.jsonl'), 'bad\n' + line(2, {
    agent: 'reader', tool: 'pc_code', code: 'ok', durationMs: 5, script: 'private',
  }) + '{"time":')
  const result = activity(root)
  assert.deepEqual(result.rows.map(r => r.event), ['Engine event', 'pc_code', 'Listening'])
  assert.equal(result.skipped, 1)
  assert.equal(result.rows[1]?.ms, 5)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  const startup = ['Router port unavailable', 'Unsupported database format']
  writeFileSync(join(root, 'engine.jsonl'), startup.map((event, i) => line(5 - i, { event })).toReversed().join(''))
  assert.deepEqual(activity(root).rows.slice(0, 2).map(r => r.event), startup)
  writeFileSync(join(root, 'engine.jsonl'), Array.from({ length: 120 }, (_, i) => line(i + 10, { event: 'Listening' })).join(''))
  assert.equal(activity(root).rows.length, 100)
  assert.equal(activity(root).rows[0]?.time, new Date(129).toISOString())
})

test('the detailed list names every tool and distinguishes callers of a shared agent', t => {
  const root = mkdtempSync(join(tmpdir(), 'activity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'agents', 'private', 'policy-0123456789ab')
  mkdirSync(folder, { recursive: true })
  const line = (n: number, tool: string, caller?: string) => JSON.stringify({ time: new Date(n), agent: 'policy-0123456789ab', connection: 'c', code: 'ok', tool, caller }) + '\n'
  writeFileSync(join(folder, 'log.jsonl'), line(1, 'dream', 'not a mark') + line(2, 'pc_edit') + line(3, 'pc_read', 'f9e8d7c6b5a4') + line(4, 'pc_view', '0a1b2c3d4e5f'))
  assert.deepEqual(activity(root, true).rows.map(r => [r.event, r.chat]), [['pc_view', '0a1b2c'], ['pc_read', 'f9e8d7'], ['pc_edit', undefined], ['Other call', undefined]])
})

test('the call logged last is the last action after the clock was set back, also across a rotation', t => {
  const root = mkdtempSync(join(tmpdir(), 'activity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'agents', 'private', 'reader')
  mkdirSync(folder, { recursive: true })
  const write = (name: string, rows: [string, number][]) => writeFileSync(join(folder, name), rows.map(([tool, n]) =>
    JSON.stringify({ time: new Date(n), agent: 'reader', connection: 'c', code: 'ok', tool }) + '\n').join(''))
  const shown = () => activity(root, true).rows.map(r => [r.event, Date.parse(r.time)])
  write('log.jsonl', [['pc_edit', 20], ['pc_write', 30]])
  write('log.jsonl.1', [['pc_read', 10], ['pc_view', 900], ['pc_grep', 910]])
  assert.deepEqual(shown(), [['pc_write', 30], ['pc_edit', 20], ['pc_grep', 20], ['pc_view', 20], ['pc_read', 10]])
  // A clock that was behind for a while misplaces its own rows alone.
  write('log.jsonl', [['pc_edit', 5], ['pc_write', 1000]])
  assert.deepEqual(shown(), [['pc_write', 1000], ['pc_grep', 910], ['pc_view', 900], ['pc_read', 10], ['pc_edit', 5]])
})

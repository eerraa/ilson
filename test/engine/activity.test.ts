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
  writeFileSync(join(root, 'engine.jsonl'), Array.from({ length: 120 }, (_, i) => line(i + 10, { event: 'Listening' })).join(''))
  assert.equal(activity(root).rows.length, 100)
  assert.equal(activity(root).rows[0]?.time, new Date(129).toISOString())
})

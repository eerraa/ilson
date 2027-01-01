import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, node } from './fixture.ts'

test('a refused call names the field that does not exist', async t => {
  const f = fixture(t), w = await f.start()
  assert.match((await w.error('pc_grep', { query: 'x' }, 'invalid')).message, /Unknown field: query/)
})

test('an empty list of tracked or produced files is none', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all' })
  const { status, code } = await w.ok('pc_exec', { ...node('run', ''), track: [], produces: [], waitSeconds: 10 })
  assert.deepEqual([status, code], ['exited', 0])
})

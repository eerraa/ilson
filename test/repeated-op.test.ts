// All workers of a conversation share the operation ids of their connection, and none knows which ones the others used.
// A name as plain as "test-1" for the same command then brings the result of an earlier run, and says so.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { engine } from './engine/fixture.ts'

test('a worker can tell the old result of another worker from its own run', async t => {
  const f = await engine(t), c = await f.connect(), a = await c.add('shared')
  const state = join(f.project, 'state.txt')
  const run = async (window: string, op: string) => {
    const r = await c.rpc('tools/call', { name: 'pc_exec', _meta: { 'openai/session': 'one-conversation', windowId: window },
      arguments: { agent: a.agent, op, program: process.execPath, args: ['-e', 'console.log(require("fs").readFileSync("state.txt","utf8"))'], waitSeconds: 10 } })
    return JSON.parse(r.content[0].text)
  }
  writeFileSync(state, 'broken')
  const first = await run('worker-1:0', 'test-1')
  assert.equal(first.output, 'broken\n')
  writeFileSync(state, 'fixed')
  assert.equal((await run('worker-2:0', 'test-2')).output, 'fixed\n')
  const second = await run('worker-3:0', 'test-1')
  assert.deepEqual(second, { ...first, earlierRun: true })
})

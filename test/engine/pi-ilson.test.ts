import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { ToolCall } from '@earendil-works/pi-ai'
import { openPiWorkflow } from '../../src/pi.ts'
import { checkEvidence, ilsonTools } from '../../src/pi-ilson.ts'
import { engine } from './fixture.ts'

test('Pi and live Ilson RPC bind a worker, route Code Mode, and recover the assigned check without repeating its effect', async t => {
  const f = await engine(t)
  const rights = ['--write', '--commands', 'named']
  const c = await f.connect(rights)
  await f.run('program', 'set', c.connection, 'verify', '--', process.execPath, 'verify.mjs')
  const worker = await c.add('worker', [...rights, '--program', 'verify'])
  const reader = await c.add('reader', [])
  const privateDir = join(f.root, 'session')
  mkdirSync(privateDir)
  writeFileSync(join(f.project, 'verify.mjs'), "import {appendFileSync} from 'node:fs'; appendFileSync('runs','x')")
  const op = 'assigned', track = ['test.txt', 'verify.mjs']
  const { job } = await worker.ok('pc_exec', { program: 'verify', args: [], op, track })
  const all = await ilsonTools(c.rpc, reader.agent,
    ['pc_code', 'pc_read', 'pc_glob', 'pc_grep', 'pc_write', 'pc_edit', 'pc_exec', 'pc_job'])
  assert.equal(all.length, 8)
  const request = (name: string, args: ToolCall['arguments']): ToolCall =>
    ({ type: 'toolCall', name, arguments: args, id: name })
  const calls = [
    request('pc_read', { path: 'test.txt' }),
    request('pc_code', { script: "return (await tools.pc_read({path:'test.txt'})).text" }),
    request('pc_exec', { op: 'denied', program: 'verify', args: [] }),
    request('pc_exec', { op: 'forged', program: 'verify', args: [], agent: worker.agent }),
  ]
  const check = () => checkEvidence(c.rpc, worker.agent, op, job, track)
  let transcript = ''
  const { session, run } = await openPiWorkflow({
    cwd: f.project, privateDir, scope: reader.key + '/inspect', tools: all, effort: 'high', enabled: true, followUps: 0,
    async receive(ctx) {
      transcript = JSON.stringify(ctx.messages)
      return calls.length ? [calls.shift()!] : 'done'
    },
    evidence: check,
  })
  try {
    assert.equal((await run('Inspect')).status, 'passed')
    assert.match(transcript, /original/)
    assert.match(transcript, /denied/)
    assert.equal(readFileSync(join(f.project, 'runs'), 'utf8'), 'x')
    assert.equal((await checkEvidence(c.rpc, worker.agent, op, 'other', track)).status, 'missing')
    assert.equal((await checkEvidence(c.rpc, worker.agent, op, job, [...track, 'other'])).status, 'missing')
    writeFileSync(join(f.project, 'test.txt'), 'changed')
    assert.equal((await check()).status, 'missing')
    assert.equal((await checkEvidence(c.rpc, reader.agent, op, job, track)).status, 'blocked')
  } finally { session.dispose() }
})

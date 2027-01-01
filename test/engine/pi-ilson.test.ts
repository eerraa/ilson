import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { ToolCall } from '@earendil-works/pi-ai'
import { openPiWorkflow } from '../../src/harness/pi.ts'
import { checkEvidence, ilsonTools } from '../../src/harness/pi-ilson.ts'
import { hash } from '../../src/worker/protocol.ts'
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
    ['pc_code', 'pc_read', 'pc_view', 'pc_glob', 'pc_grep', 'pc_write', 'pc_edit', 'pc_exec', 'pc_job'])
  assert.equal(all.length, 9)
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

test('Pi evidence binds each checked artifact to the assigned producer, not the recent warning history', async () => {
  const pin = { op: 'compile', job: 'build-1', required: ['source'], artifacts: ['a.js', 'b.js'] }
  const current = (...paths: string[]) => ({
    state: 'match', files: paths.map(path => ({ path, version: hash(path), state: 'match' })),
  })
  const built = { job: pin.job, status: 'exited', code: 0, inputs: current('source'), outputs: current('a.js', 'b.js') }
  const tested = { job: 'check-1', status: 'exited', code: 0, inputs: current('test', 'b.js', 'a.js') }
  async function verify(build: object | null = {}, check: object | null = {}, plan = pin) {
    const pending = new Map<string, object | null>([
      [pin.op, build && { ...built, ...build }], ['test', check && { ...tested, ...check }],
    ])
    const result = await checkEvidence(async (method, params) => {
      const { op } = (params as { arguments: { op: string } }).arguments
      assert.equal(method, 'tools/call')
      assert.deepEqual(params, { name: 'pc_job', arguments: { agent: 'worker', op, waitSeconds: 0 } })
      const row = pending.get(op)
      assert.ok(pending.delete(op))
      return { isError: row === null, content: [{ type: 'text', text: JSON.stringify(row) }] }
    }, 'worker', 'test', tested.job, ['test'], plan)
    assert.equal(pending.size, 0)
    return result
  }

  const pass = await verify()
  assert.ok(pass.status === 'passed')
  assert.equal(pass.checked, pass.revision)
  assert.match(pass.revision, /^[0-9a-f]{64}$/)
  const revised = await verify({ inputs: current('source', 'config') })
  assert.equal(revised.status, 'passed')
  assert.notEqual(revised.revision, pass.revision)

  // After 32 unrelated builds a stale source has no automatic warning on the green check.
  const stale = await verify({ inputs: { ...built.inputs, state: 'changed' } })
  assert.deepEqual(stale, { revision: '', op: 'test', status: 'missing' })
  assert.equal((await verify({}, {}, { ...pin, artifacts: [] })).status, 'missing')
  assert.equal((await verify({}, {}, { ...pin, required: [] })).status, 'missing')
  assert.equal((await verify({ outputs: undefined })).status, 'missing')
  const warning = { inputs: { ...tested.inputs, buildWarning: 'unknown' } }
  assert.equal((await verify({ code: 1 }, warning)).status, 'failed')
  const all = current('source', 'test', 'a.js', 'b.js')
  for (const [patch, status] of [
    [null, 'blocked'], [{ status: 'running' }, 'interrupted'], [{ interrupted: true }, 'interrupted'],
    [{ code: 1 }, 'failed'], [{ job: 'wrong' }, 'missing'], [{ truncated: true }, 'missing'],
    [{ inputs: { state: 'match' } }, 'missing'], [{ inputs: current('a.js', 'b.js') }, 'missing'],
    [{ inputs: { ...all, buildWarning: 'changed' } }, 'missing'], [{ inputs: { ...all, buildWarning: 'unknown' } }, 'missing'],
    [{ outputs: { state: 'match' } }, 'missing'], [{ outputs: { ...all, state: 'unknown' } }, 'missing'],
  ] as const) {
    assert.equal((await verify(patch)).status, status)
    assert.equal((await verify({}, patch)).status, status)
  }

  const change = (snapshot: ReturnType<typeof current>, patch: object) => ({
    ...snapshot, files: snapshot.files.map(f => f.path === 'b.js' ? { ...f, ...patch } : f),
  })
  for (const patch of [{ path: 'c.js' }, { state: 'unknown' }, { version: undefined }, { version: hash('other') }]) {
    assert.equal((await verify({ outputs: change(built.outputs, patch) })).status, 'missing')
    assert.equal((await verify({}, { inputs: change(tested.inputs, patch) })).status, 'missing')
  }
  const invalid = { version: 'not-a-file-digest' }
  assert.equal((await verify({ outputs: change(built.outputs, invalid) },
    { inputs: change(tested.inputs, invalid) })).status, 'missing')
})

test('one worker slot suffices to verify a build and test after the build leaves recent history', async t => {
  const f = await engine(t, { callsPerAgent: 1 })
  const c = await f.connect()
  const worker = await c.add('single')
  const src = join(f.project, 'test.txt')
  const compile = (op: string, path: string) => worker.ok('pc_exec', {
    op, program: process.execPath, args: ['-e', "require('node:fs').copyFileSync('test.txt', process.argv[1])", path],
    track: ['test.txt'], produces: [path],
  })
  const testOutput = (op: string) => worker.ok('pc_exec', {
    op, program: process.execPath, args: ['-e', "require('node:fs').readFileSync('out.txt')"], track: ['out.txt'],
  })
  const build = await compile('build', 'out.txt')
  const pin = { op: 'build', job: build.job, required: ['test.txt'], artifacts: ['out.txt'] }
  const initial = await testOutput('initial')
  const check = (op: string, job: string, producer = pin) =>
    checkEvidence(c.rpc, worker.agent, op, job, ['out.txt'], producer)
  assert.equal((await check('initial', initial.job)).status, 'passed')
  writeFileSync(src, 'updated')
  for (let i = 1; i < 32; i++) await compile('aux-' + i, 'other-' + i)
  const other = await compile('other', 'unrelated.txt')
  const stale = await testOutput('stale')
  assert.equal(stale.code, 0)
  assert.equal(stale.inputs.buildWarning, undefined)
  assert.equal((await check('stale', stale.job)).status, 'missing')
  assert.equal((await check('stale', stale.job, { ...pin, op: 'other', job: other.job })).status, 'missing')
  const rebuilt = await compile('rebuild', 'out.txt')
  const latest = await testOutput('latest')
  assert.equal((await check('latest', latest.job, { ...pin, op: 'rebuild', job: rebuilt.job })).status, 'passed')
})

import { efforts, verificationGuide } from '../../src/effort.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openIlsonTask } from '../../src/pi-task.ts'
import { hash } from '../../src/worker/protocol.ts'
import { engine, until } from './fixture.ts'

async function setup(t: TestContext) {
  const f = await engine(t)
  const rights = ['--write', '--commands', 'named']
  const c = await f.connect(rights)
  await f.run('program', 'set', c.connection, 'verify', '--', process.execPath, 'verify.mjs')
  const worker = await c.add('worker', [...rights, '--program', 'verify'])
  writeFileSync(join(f.project, 'verify.mjs'), "import {appendFileSync,readFileSync} from 'node:fs';appendFileSync('runs','x');process.exitCode=Number(readFileSync('test.txt','utf8')!=='fixed')")
  function folder(name: string) {
    const path = join(f.root, name)
    mkdirSync(path)
    return path
  }
  const options = {
    agent: worker.agent, generation: 'grant-1', task: 'repair', rpc: c.rpc,
    cwd: f.project, privateDir: folder('private'), exchangeDir: folder('mail'),
    authorized: () => true, deadline: Date.now() + 90000, followUps: 1, effort: 'persistent' as const,
    allow: ['pc_read', 'pc_write'] as const,
  }
  const read = (name: string) => readFileSync(join(f.project, name), 'utf8')
  return { options, folder, read, worker }
}

async function turn(dir: string, step: number, reply?: unknown) {
  const path = join(dir, 'turn-' + step + '.json')
  await until(() => existsSync(path), 15000)
  const packet = JSON.parse(readFileSync(path, 'utf8'))
  if (reply) writeFileSync(join(dir, 'reply-' + step + '.json'), JSON.stringify({ id: packet.id, reply }), { flag: 'wx' })
  return packet
}

const fix = [{ type: 'toolCall', id: 'edit', name: 'pc_write',
  arguments: { path: 'test.txt', op: 'fix', mode: 'replace', base: hash('original'), content: 'fixed' } }]

test('Ilson task rejects a failed check, accepts a fresh job and resumes after Pi compaction', async t => {
  const { options, folder, read, worker } = await setup(t)
  const box = options.exchangeDir
  async function verify(op: string) {
    const required = ['test.txt', 'verify.mjs']
    const { job } = await worker.ok('pc_exec', { op, program: 'verify', args: [], track: required })
    return { job, op, required }
  }
  let pin = await verify('before')
  const config = { ...options, check: () => pin }
  const first = await openIlsonTask(config)
  try {
    const result = first.run('Repair the file')
    const start = await turn(box, 0, 'done')
    assert.match(JSON.stringify(start.messages), /first pass as a candidate/)
    const next = await turn(box, 1, fix)
    assert.equal(next.base, start.id)
    assert.match(JSON.stringify(next.messages), /Current evidence: .*failed/)
    const fixed = await turn(box, 2)
    assert.equal(read('test.txt'), 'fixed')
    assert.equal(fixed.messages.at(-1).role, 'toolResult')
    pin = await verify('after')
    await turn(box, 2, 'fixed')
    assert.equal((await result).status, 'passed')
    assert.equal((await turn(box, 3)).closed, true)
    first.compact('Retain the checked fix', 1000, 1)
  } finally { first.dispose() }
  const resume = { ...config, resume: first.filename, exchangeDir: folder('again') }
  await assert.rejects(openIlsonTask({ ...resume, generation: 'reassigned' }), /scope/)
  const second = await openIlsonTask(resume)
  try {
    const result = second.run('Check again')
    const text = JSON.stringify((await turn(resume.exchangeDir, 0, 'verified')).messages)
    assert.match(text, /Retain the checked fix/)
    assert.match(text, /Prior receipt.*after/)
    assert.match(text, /Resume the original scope/)
    assert.match(text, /first pass as a candidate/)
    assert.equal((await result).status, 'passed')
    assert.equal(read('runs'), 'xx')
  } finally { second.dispose() }
  const fresh = folder('duplicate')
  const third = await openIlsonTask({ ...resume, exchangeDir: fresh })
  try {
    const rejected = assert.rejects(third.run('Audit'), /Incomplete/)
    await turn(fresh, 0, [{ ...fix[0], arguments: { path: 'other', op: 'other', mode: 'create', content: 'bad' } }])
    await rejected
    assert.equal(existsSync(join(options.cwd, 'other')), false)
    assert.equal(existsSync(join(fresh, 'turn-1.json')), false)
  } finally { third.dispose() }
})

test('Ilson task fails closed on overlapping folders, expired grants and permission loss while waiting', async t => {
  const { options, read } = await setup(t)
  let live = true
  const config = { ...options, authorized: () => live, check: () => undefined }
  await assert.rejects(openIlsonTask({ ...config, privateDir: options.cwd }), /Overlapping/)
  await assert.rejects(openIlsonTask({ ...config, deadline: Date.now() }), /authorization/)
  const flow = await openIlsonTask(config)
  try {
    const rejected = assert.rejects(flow.run('Repair'), /Incomplete/)
    await turn(options.exchangeDir, 0)
    live = false
    await turn(options.exchangeDir, 0, fix)
    await rejected
    assert.equal(read('test.txt'), 'original')
  } finally { flow.dispose() }
})


test('all effort profiles reach the peer through initial, correction, compaction and resume turns', async t => {
  const { options, folder } = await setup(t)
  for (const effort of efforts) for (const restricted of [false, true]) {
    const config = {
      ...options, effort, restricted, allowDelegation: true,
      exchangeDir: folder(effort + restricted),
      async evidence(answer: string) {
        return answer === 'ok' ? { status: 'passed' as const, revision: 'v', checked: 'v' }
          : { status: 'failed' as const, revision: '' }
      },
    }
    const check = (packet: Awaited<ReturnType<typeof turn>>, restore: boolean) => {
      assert.equal(packet.requestedProfile, effort)
      const text = JSON.stringify(packet.messages.at(-1))
      assert.ok(text.includes(verificationGuide))
      assert.equal(text.includes('Resume the original scope'), restore)
      assert.equal(text.includes('delegate independent work'), effort === 'ultra' && !restricted)
      assert.equal(text.includes('Do not delegate.'), restricted)
      assert.equal(text.includes('first pass as a candidate'), effort === 'persistent')
      assert.equal(text.includes('planning window ends'), effort === 'persistent' && !restricted)
    }
    const first = await openIlsonTask(config)
    try {
      const initial = first.run('Inspect')
      check(await turn(config.exchangeDir, 0, 'bad'), false)
      const correction = await turn(config.exchangeDir, 1, 'ok')
      assert.match(JSON.stringify(correction.messages), /Compare every requirement.*Current evidence: .*failed/)
      assert.equal((await initial).status, 'passed')
      first.compact('Retain inspection', 200)
      const compacted = first.run('Audit')
      check(await turn(config.exchangeDir, 3, 'ok'), true)
      assert.equal((await compacted).status, 'passed')
    } finally { first.dispose() }
    const exchangeDir = folder(effort + restricted + '-resume')
    const resumed = await openIlsonTask({ ...config, resume: first.filename, exchangeDir })
    try {
      const verify = resumed.run('Recheck')
      check(await turn(exchangeDir, 0, 'ok'), true)
      assert.equal((await verify).status, 'passed')
    } finally { resumed.dispose() }
  }
})


test('a separate Ilson peer reads the packet and returns a single reply after a wait', async t => {
  const { options } = await setup(t)
  const other = await engine(t)
  const box = join(other.project, 'exchange')
  mkdirSync(box)
  const peer = await (await other.connect(['--write'])).add('peer', ['--write'], box)
  const flow = await openIlsonTask({ ...options, exchangeDir: box, followUps: 0, check: () => undefined })
  try {
    const pending = flow.run('Inspect the file')
    const packet = await turn(box, 0)
    const get = async (index: number) => JSON.parse((await peer.ok('pc_read', { path: 'turn-' + index + '.json' })).text)
    assert.deepEqual(await get(0), packet)
    const respond = (step: number, id: string, reply: unknown) => peer.ok('pc_write', {
      mode: 'create', path: 'reply-' + step + '.json', op: 'reply-' + step, content: JSON.stringify({ id, reply }),
    })
    await respond(0, packet.id, [{ type: 'toolCall', id: 'read', name: 'pc_read', arguments: { path: 'test.txt' } }])
    await turn(box, 1)
    const next = await get(1)
    assert.equal(next.base, packet.id)
    // Only what is new travels: no kept message, and no tools or instructions that stayed the same.
    assert.deepEqual([packet.keep, next.step, next.keep, next.tools, next.instructions], [0, 1, packet.messages.length, undefined, undefined])
    assert.deepEqual(next.messages.map((m: { role: string }) => m.role), ['assistant', 'toolResult'])
    assert.match(JSON.stringify(next.messages), /original/)
    await respond(1, next.id, 'complete')
    assert.equal((await pending).status, 'missing')
    assert.equal((await get(2)).status, 'missing')
  } finally { flow.dispose() }
})


test('a lost response after publication resumes with the receipt and never repeats the write', async t => {
  const { options, read, folder } = await setup(t)
  const config = { ...options, followUps: 0, check: () => undefined }
  const flow = await openIlsonTask(config)
  try {
    const rejected = assert.rejects(flow.run('Repair'), /Incomplete/)
    await turn(options.exchangeDir, 0, fix)
    await turn(options.exchangeDir, 1)
    assert.equal(read('test.txt'), 'fixed')
    await flow.abort()
    await rejected
  } finally { flow.dispose() }
  const exchangeDir = folder('resume')
  const resumed = await openIlsonTask({ ...config, resume: flow.filename, exchangeDir })
  try {
    const result = resumed.run('Inspect receipts')
    const packet = await turn(exchangeDir, 0, 'done')
    assert.equal(packet.keep, 0)
    assert.match(JSON.stringify(packet.messages), /Resume the original scope/)
    assert.match(JSON.stringify(packet.messages), new RegExp(hash('fixed')))
    assert.equal((await result).status, 'missing')
    assert.equal(read('test.txt'), 'fixed')
  } finally { resumed.dispose() }
})

test('image payloads use separate hashed files and the packet keeps the new tool result', async t => {
  const { options } = await setup(t)
  const data = Buffer.alloc(5000, 7)
  const rpc: typeof options.rpc = async (method, params, signal) => {
    const result = await options.rpc(method, params, signal)
    if (method === 'tools/call') result.content.push({ type: 'image', mimeType: 'image/png', data: data.toString('base64') })
    return result
  }
  const flow = await openIlsonTask({ ...options, rpc, followUps: 0, check: () => undefined })
  try {
    const pending = flow.run('Read')
    await turn(options.exchangeDir, 0, [{ type: 'toolCall', id: 'image', name: 'pc_read', arguments: { path: 'test.txt' } }])
    const packet = await turn(options.exchangeDir, 1, 'done')
    assert.deepEqual(packet.images, ['view-1-0.txt'])
    const image = packet.messages.at(-1).content.at(-1)
    assert.equal(image.data, undefined)
    assert.equal(image.sha256, hash(data))
    assert.deepEqual(Buffer.from(readFileSync(join(options.exchangeDir, image.path), 'utf8'), 'base64'), data)
    assert.equal((await pending).status, 'missing')
  } finally { flow.dispose() }
})

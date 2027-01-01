import assert from 'node:assert/strict'
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { node } from '../worker/fixture.ts'
import { engine, long, read, stall, until } from './fixture.ts'
import { processes } from './processes.ts'

test('synchronous reservations during startup and at the agent and worker limits', async t => {
  const f = await engine(t, { workersOnPC: 1, callsPerAgent: 4 })
  const c = await f.connect()
  const a = await c.add('one'), b = await c.add('two')
  const start = a.ok('pc_exec', long('run'))
  await until(() => a.worker()?.state === 'starting')
  // A call that comes while the worker starts waits for it.
  await a.ok('pc_read', read)
  const { job } = await start
  await until(() => existsSync(join(a.state, job + '.started')))
  await b.error('pc_read', read, 'busy')
  const waits = Array.from({ length: 4 }, () => a.ok('pc_job', { job, waitSeconds: 100 }))
  await until(() => a.worker()?.calls.size === 4)
  await a.error('pc_read', read, 'busy')
  await a.ok('pc_job', { job, cancel: true })
  for (const result of await Promise.all(waits)) assert.equal(result.status, 'cancelled')
})

test('connection and machine limits count across agents and preserve cancellation', async t => {
  const f = await engine(t, { callsPerConnection: 1, callsOnPC: 2 })
  const first = await f.connect(), second = await f.connect(), third = await f.connect()
  const a = await first.add('one'), b = await first.add('two')
  const c = await second.add('one'), d = await third.add('one')
  const { job } = await a.ok('pc_exec', long('first'))
  const wait = a.ok('pc_job', { job, waitSeconds: 15 })
  await until(() => a.worker()?.calls.size === 1)
  await b.error('pc_read', read, 'busy')
  const other = await c.ok('pc_exec', long('second'))
  const wait2 = c.ok('pc_job', { job: other.job, waitSeconds: 15 })
  await until(() => c.worker()?.calls.size === 1)
  await d.error('pc_read', read, 'busy')
  await a.ok('pc_job', { job, cancel: true })
  await wait
  await d.ok('pc_read', read)
  await c.ok('pc_job', { job: other.job, cancel: true })
  await wait2
})

test('a disconnected wait is cancelled and its done frees the slot without ending the job', async t => {
  const f = await engine(t, { callsPerAgent: 1 })
  const a = await (await f.connect()).add('one')
  const { job } = await a.ok('pc_exec', long('run'))
  const abort = new AbortController()
  const wait = a.call('pc_job', { job, waitSeconds: 100 }, abort.signal)
  await until(() => a.worker()?.calls.size === 1)
  const original = a.worker()
  abort.abort()
  await assert.rejects(wait, { name: 'AbortError' })
  await until(() => original?.calls.size === 0, 3000)
  assert.equal((await a.ok('pc_job', { job })).status, 'running')
  assert.equal(a.worker(), original)
  assert.match(readFileSync(join(a.state, 'log.jsonl'), 'utf8'), /"code":"cancelled"/)
})

test('worker death loses the call, preserves its unfinished reservation and starts a new incarnation', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('one')
  const effect = join(f.project, 'effect')
  const args = node('once', "require('fs').appendFileSync('effect','x');setTimeout(()=>{},60000)")
  const result = a.error('pc_exec', args, 'worker_lost')
  await until(() => existsSync(effect))
  const first = a.worker()!
  const worker = (await processes([first.child.pid!])).find(p => p.Name === 'node.exe')
  assert.ok(worker && worker.ParentProcessId === first.child.pid)
  process.kill(worker.ProcessId)
  await result
  await a.error('pc_exec', args, 'unknown_outcome')
  assert.notEqual(first.incarnation, a.worker()!.incarnation)
  assert.equal(readFileSync(effect, 'utf8'), 'x')
  assert.equal((await a.ok('pc_job', { op: args.op })).status, 'unknown')
})

test('a stalled regular expression ends alone: other calls of its worker process and their commands go on', async t => {
  const f = await engine(t, { callSeconds: 2 })
  const a = await (await f.connect()).add('one')
  const { job } = await a.ok('pc_exec', long('run'))
  const worker = a.worker()
  const { nextCursor } = await a.ok('pc_glob', { pattern: '*', limit: 1 })
  const hung = [a.error('pc_grep', stall, 'deadline'), a.error('pc_grep', stall, 'deadline')]
  await delay(200)
  const time = performance.now()
  await Promise.all([a.ok('pc_read', read), a.ok('pc_grep', { pattern: 'original' }), a.ok('pc_glob', { pattern: '*', limit: 1, cursor: nextCursor })])
  assert.ok(performance.now() - time < 1500)
  await Promise.all(hung)
  await until(() => !a.worker()!.calls.size)
  assert.equal(a.worker(), worker)
  assert.equal((await a.ok('pc_job', { job })).status, 'running')
  assert.equal((await a.ok('pc_grep', { pattern: 'original' })).matches.length, 1)
})

test('writers wait for each other in one folder, and commands for a place', async t => {
  const f = await engine(t, { commands: 2 })
  const a = await (await f.connect()).add('one')
  const writes = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    a.ok('pc_write', { path: 'new/file' + i, op: 'write-' + i, mode: 'create', content: String(i) })))
  assert.equal(writes.length, 12)
  for (let i = 0; i < 12; i++) assert.equal(readFileSync(join(f.project, 'new', 'file' + i), 'utf8'), String(i))
  // The same command twice while it waits for a place still runs once.
  const add = (op: string) => ({ ...node(op, "require('fs').appendFileSync('ran','" + op + "');setTimeout(()=>{},300)"), waitSeconds: 20 })
  const runs = await Promise.all(['1', '2', '3', '4', '5', '5'].map(op => a.ok('pc_exec', add(op))))
  assert.ok(runs.every(r => r.status === 'exited' && r.code === 0))
  assert.deepEqual([...readFileSync(join(f.project, 'ran'), 'utf8')].sort(), ['1', '2', '3', '4', '5'])
})

test('a worker process that does not answer trips only its own watchdog', async t => {
  const f = await engine(t, { callSeconds: 2 })
  const c = await f.connect()
  const a = await c.add('stalled'), b = await c.add('normal')
  await Promise.all([a.ok('pc_read', read), b.ok('pc_read', read)])
  const before = performance.now()
  const original = a.worker()!
  original.child.stdout.pause()
  const hung = a.error('pc_read', read, 'deadline')
  await until(() => a.worker()?.calls.size === 1)
  await delay(100)
  const waiting = a.error('pc_read', read, 'deadline')
  for (let i = 0; i < 5; i++) {
    const time = performance.now()
    await b.ok('pc_read', read)
    assert.ok(performance.now() - time < 1000)
    await delay(100)
  }
  await Promise.all([hung, waiting])
  assert.ok(performance.now() - before >= 1900 && performance.now() - before < 3500)
  assert.equal(a.worker()?.calls.size, 2)
  await until(() => !a.worker())
  assert.ok(performance.now() - before >= 3800)
  assert.equal(original.calls.size, 0)
  assert.equal(original.state, 'dead')
  assert.equal((await a.ok('pc_read', read)).text, 'original')
  assert.notEqual(a.worker()!.incarnation, original.incarnation)
})

test('a worker killed holding the publication lock releases it and never replays the write', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one'), b = await c.add('two')
  const { version: base } = await a.ok('pc_read', read)
  await b.ok('pc_read', read)
  const args = { ...read, op: 'write', base, mode: 'replace', content: 'complete' }
  const holder = openSync(join(f.project, read.path), 'r')
  try {
    const locked = Promise.withResolvers<void>()
    a.worker()!.child.stdout.on('data', chunk => {
      // The publish question is sent only under the acquired lock, after reservation.
      if (chunk.toString().includes('"for":"publish"')) locked.resolve()
    })
    const first = a.error('pc_write', args, 'worker_lost')
    await Promise.race([locked.promise, first.then(() => assert.fail('No lock held'))])
    // The other writer takes its turn when the lock is free, and finds the file unchanged.
    const second = b.ok('pc_write', args)
    await delay(200)
    a.worker()!.child.kill()
    await first
    closeSync(holder)
    await second
  } finally { try { closeSync(holder) } catch { /* Closed above. */ } }
  await a.error('pc_write', args, 'unknown_outcome')
  assert.equal((await a.ok('pc_read', read)).text, 'complete')
})

test('disconnect does not free a stalled call before completion or watchdog exit', async t => {
  const f = await engine(t, { callsPerAgent: 1, callSeconds: 2 })
  const a = await (await f.connect()).add('one')
  await a.ok('pc_read', read)
  const abort = new AbortController()
  a.worker()!.child.stdout.pause()
  const hung = a.call('pc_read', read, abort.signal)
  await until(() => a.worker()?.calls.size === 1)
  await delay(100)
  abort.abort()
  await assert.rejects(hung, { name: 'AbortError' })
  await until(() => !!a.worker()?.calls.values().next().value?.signal.aborted)
  await a.error('pc_read', read, 'busy')
  await until(() => !a.worker())
  await a.ok('pc_read', read)
})

test('cancel reserve requires a ready command worker and enforces both aggregate allowances', async t => {
  const f = await engine(t, { callsPerConnection: 1, callsOnPC: 1 })
  const first = await f.connect(), second = await f.connect(), third = await f.connect()
  const cold = await first.add('cold')
  const reader = await first.add('reader', [])
  const clients = [await first.add('one'), await first.add('two'), await first.add('three'),
    await second.add('one'), await second.add('two'), await third.add('one')]
  for (const a of [...clients, reader]) await a.ok('pc_read', read)
  const [a, b, c, d, e, other] = clients
  const cancel = { job: 'missing', cancel: true }
  const open = []
  for (const client of [a!, b!, d!, e!]) client.worker()!.child.stdout.pause()
  try {
    open.push(a!.ok('pc_read', read))
    await until(() => a!.worker()?.calls.size === 1)
    await cold.error('pc_job', cancel, 'busy')
    assert.equal(cold.worker(), undefined)
    await reader.error('pc_job', cancel, 'busy')
    await a!.error('pc_job', { cancel: true }, 'busy')
    await a!.error('pc_job', { ...cancel, op: 'also' }, 'busy')
    for (const client of [a!, b!, d!, e!]) {
      open.push(client.error('pc_job', cancel, 'not_found'))
      await until(() => !!client.worker() && [...client.worker()!.calls.values()].some(call => call.extra))
      await client.error('pc_job', cancel, 'busy')
      if (client === b) await c!.error('pc_job', cancel, 'busy')
    }
    await other!.error('pc_job', cancel, 'busy')
  } finally {
    for (const client of clients) client.worker()?.child.stdout.resume()
    await Promise.all(open)
  }
})

test('deadline answers a dispatched change and rejects a late publish permit before freeing its slot', async t => {
  const f = await engine(t, { callsPerAgent: 1, callSeconds: 1 })
  const a = await (await f.connect()).add('writer')
  // The first call also starts the worker. On a busy PC that alone can take longer than a call may last here.
  const end = performance.now() + 15_000
  while ((await a.call('pc_read', read)).error && performance.now() < end) await delay(50)
  const child = a.worker()!.child
  const args = { path: 'new/file', op: 'once', mode: 'create', content: 'x' }
  let locks = 0
  const sent: any[] = []
  const write = child.stdin.write.bind(child.stdin)
  t.mock.method(child.stdin, 'write', (line: string) => {
    const message = JSON.parse(line)
    sent.push(message)
    if (message.t === 'lock' && message.ok && ++locks === 2) child.stdout.pause()
    return write(line)
  })
  try {
    const result = await a.call('pc_write', args)
    assert.equal(result.error.code, 'deadline')
    assert.match(result.error.message, /same op/)
    assert.deepEqual(result.error.createdFolders, ['new'])
    assert.ok(sent[0].deadline <= Date.now())
    assert.equal(a.worker()?.calls.size, 1)
    await a.error('pc_read', read, 'busy')
  } finally { child.stdout.resume() }
  await until(() => a.worker()?.calls.size === 0)
  assert.ok(sent.some(m => m.t === 'permit' && !m.ok))
  assert.equal(existsSync(join(f.project, args.path)), false)
  assert.ok(existsSync(join(f.project, 'new')))
  const retry = await a.ok('pc_write', args)
  assert.equal(retry.createdFolders, undefined)
  assert.equal(readFileSync(join(f.project, args.path), 'utf8'), 'x')
})

test('missing acknowledgements give deadline and preserve partial folders on direct and script calls', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  await a.ok('pc_read', read)
  const stdin = a.worker()!.child.stdin
  const write = stdin.write.bind(stdin)
  let permit = 0
  const mock = t.mock.method(stdin, 'write', (line: string) => {
    const m = JSON.parse(line)
    if (m.t === 'permit' && ++permit % 2 === 0) return true
    return write(line)
  })
  const args = (op: string) => ({ op, mode: 'create', path: op + '/file', content: 'ok' })
  const direct = await a.call('pc_write', args('direct'))
  const inner = await a.ok('pc_code', { script: 'return await tools.pc_write(' + JSON.stringify(args('inner')) + ')' })
  mock.mock.restore()
  for (const [op, reply] of [['direct', direct], ['inner', inner.value]] as const) {
    assert.equal(reply.error.code, 'deadline')
    assert.deepEqual(reply.error.createdFolders, [op])
    assert.equal(existsSync(join(f.project, op, 'file')), false)
    await a.ok('pc_write', { ...args(op), content: 'retry' })
  }
  assert.equal(inner.calls[0].code, 'deadline')
})

test('missing lock, inner, start and cancel acknowledgements are not refusals', async t => {
  const f = await engine(t, { callSeconds: 4 })
  const a = await (await f.connect()).add('writer')
  const { job } = await a.ok('pc_exec', long('live'))
  const stdin = a.worker()!.child.stdin
  const write = stdin.write.bind(stdin)
  const mock = t.mock.method(stdin, 'write', (line: string) =>
    ['lock', 'inner', 'permit'].includes(JSON.parse(line).t) || write(line))
  const start = node('start', '')
  const [, , , inner] = await Promise.all([
    a.error('pc_write', { op: 'lock', mode: 'create', path: 'new', content: 'x' }, 'deadline'),
    a.error('pc_exec', start, 'deadline'),
    a.error('pc_job', { job, cancel: true }, 'deadline'),
    a.ok('pc_code', { script: 'return await tools.pc_read({path:"test.txt"})' }),
  ])
  mock.mock.restore()
  assert.equal(inner.value.error.code, 'deadline')
  assert.equal(inner.calls[0].code, 'deadline')
  assert.equal((await a.ok('pc_job', { job })).status, 'running')
  await a.ok('pc_job', { job, cancel: true })
  await a.ok('pc_exec', start)
})

test('small deadline answers keep complete folder names and count any that cannot fit', async t => {
  const f = await engine(t, { answerBytes: 128 })
  const a = await (await f.connect()).add('writer')
  const args = { op: 'long', mode: 'create', path: 'new/' + '한'.repeat(40) + '/file', content: 'ok' }
  await a.error('pc_job', { job: 'missing' }, 'not_found')
  const stdin = a.worker()!.child.stdin
  const write = stdin.write.bind(stdin)
  let permits = 0
  const mock = t.mock.method(stdin, 'write', (line: string) =>
    (JSON.parse(line).t === 'permit' && ++permits === 2) || write(line))
  const reply = await a.call('pc_write', args)
  mock.mock.restore()
  assert.equal(reply.error.code, 'deadline')
  assert.deepEqual(reply.error.createdFolders, ['new'])
  assert.equal(reply.error.omittedFolders, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 128)
  await a.ok('pc_write', args)
})

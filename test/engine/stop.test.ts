import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { mark, markPrefix } from '../../src/marks.ts'
import { openDatabase } from '../../src/state.ts'
import { startRouter } from '../../src/router.ts'
import { launcher, node } from '../worker/fixture.ts'
import { engine, read, until } from './fixture.ts'
import { alive, processes } from './processes.ts'

const tree = { ...node('tree', `
  const child = require('child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},60000)'],
    {detached:true, stdio:'ignore', windowsHide:true})
  require('fs').writeFileSync('pids', JSON.stringify([process.pid, child.pid]))
  setTimeout(()=>{},60000)
`), waitSeconds: 0 }

async function commandPids(folder: string) {
  const file = join(folder, 'pids')
  await until(() => existsSync(file) && !!readFileSync(file, 'utf8'))
  const pids: number[] = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(pids.every(alive))
  return pids
}

test('stop confirms exit of two workers and a command with a detached child, persists across restart', async t => {
  const f = await engine(t, {}, {}, true)
  const c = await f.connect()
  const a = await c.add('one'), b = await c.add('two')
  await Promise.all([a.ok('pc_exec', tree), b.ok('pc_read', read)])
  const pids = await commandPids(f.project)
  const launchers = [a.worker()!.child.pid!, b.worker()!.child.pid!]
  const workers = (await processes(launchers)).filter(p => p.Name === 'node.exe')
  assert.equal(workers.length, 2)
  const report = await f.run('stop')
  assert.match(report, /requested: 1\nseen: yes\ndone: 2 workers ended/)
  assert.equal(f.workers.size, 0)
  assert.ok([...launchers, ...pids, ...workers.map(w => w.ProcessId)].every(pid => !alive(pid)))
  const status = await f.list('status')
  assert.equal(status.router.live, true)
  assert.equal(status.router.seen, 1)
  assert.equal(status.router.completed, 1)
  assert.equal(status.router.confirmed, 1)
  assert.equal(status.router.ended, 2)
  await a.error('pc_read', read, 'denied')
  f.http.close()
  await f.closed
  const restarted = await startRouter({ local: true, port: 0, shareLocalPorts: true })
  try {
    f.move(restarted.url)
    const fresh = await f.list('status')
    assert.equal(fresh.stopped, true)
    assert.notEqual(fresh.router.boot, status.router.boot)
    await a.error('pc_read', read, 'denied')
    await f.run('resume')
    assert.equal(restarted.workers.size, 0)
    await a.ok('pc_read', read)
  } finally {
    restarted.http.close()
    await restarted.closed
  }
  assert.equal((await f.list('status')).router.live, false)
  assert.match(await f.run('stop'), /requested: 2\nseen: no live router\ndone: unconfirmed/)
})

test('resume in the same turn cannot hide a stop from the next tick', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('one')
  await a.ok('pc_read', read)
  const old = a.worker()
  const report = f.run('stop')
  await f.run('resume')
  assert.equal((await f.list('status')).stopped, false)
  assert.match(await report, /done: 1 workers ended/)
  assert.equal(a.worker(), undefined)
  await a.ok('pc_read', read)
  const next = a.worker()
  assert.notEqual(old, next)
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert.equal(a.worker(), next)
})

test('a leftover worker pipe gates startup', async t => {
  const f = await engine(t)
  f.http.close()
  await f.closed
  const marker = await mark(markPrefix(f.home) + 'worker-stray')
  const start = () => startRouter({ local: true, port: Number(new URL(f.url).port) })
  try {
    await assert.rejects(start(), /still owns/)
  } finally { marker.close() }
})

function startCLI(home: string) {
  const entry = resolve(import.meta.dirname, '../../src/cli.ts')
  const child = spawn(launcher, ['--', process.execPath, entry, 'start', '--local', '--port', '0'],
    { windowsHide: true, env: { ...process.env, ILSON_HOME: home, ILSON_LAUNCHED: '1' } })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const closed = once(child, 'close')
  return { output: () => output, child, closed, stop: async () => {
    if (child.exitCode === null) child.kill()
    await closed
  } }
}

test('independent CLI starts compete for one home', async t => {
  const f = await engine(t)
  const home = join(f.root, 'fresh')
  const starts = [startCLI(home), startCLI(home)]
  try {
    await until(() => starts.every(s => s.output().includes('Listening on') || s.child.exitCode !== null), 9000)
    for (const start of starts) if (start.child.exitCode !== null) await start.closed
    const seen = () => JSON.stringify(starts.map(s => [s.child.exitCode, s.output()]))
    assert.equal(starts.filter(s => s.output().includes('Listening on')).length, 1, seen())
    assert.equal(starts.filter(s => s.output().includes('still owns')).length, 1, seen())
  } finally { await Promise.all(starts.map(s => s.stop())) }
})

test('CLI cannot start while a worker is paused before binding its mark', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('starting')
  const barrier = join(f.home, 'paused')
  const release = join(f.home, 'release')
  const preload = [
    "import { Server } from 'node:net'",
    "import { existsSync, writeFileSync } from 'node:fs'",
    "const listen = Server.prototype.listen",
    "Server.prototype.listen = function (...args) {",
    "if (String(args[0]).includes('worker-')) {",
    "writeFileSync(" + JSON.stringify(barrier) + ", '')",
    "while (!existsSync(" + JSON.stringify(release) + ")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)",
    "}",
    "return listen.apply(this, args)",
    "}",
  ].join('\n')
  const previous = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
  const first = a.ok('pc_read', read)
  try {
    await until(() => existsSync(barrier))
    const prefix = markPrefix(f.home)
    const marks = readdirSync('//./pipe/').filter(s => s.startsWith(prefix))
    assert.equal(marks.length, 1)
    assert.ok(marks[0]!.startsWith(prefix + 'router-'))
    const other = startCLI(f.home)
    try {
      await until(() => other.child.exitCode !== null || other.output().includes('Listening on'), 8000)
      assert.notEqual(other.child.exitCode, null)
      await other.closed
      assert.match(other.output(), /still owns/)
    } finally { await other.stop() }
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
    writeFileSync(release, '')
    await first
  }
})

test('stop distinguishes a missing job while its launcher is alive', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('unconfirmed')
  await a.ok('pc_read', read)
  const worker = a.worker()!
  worker.jobName += '-missing'
  assert.match(await f.run('stop'), /seen: yes\ndone: 1 workers ended but not confirmed/)
  assert.equal((await f.list('status')).router.confirmed, 0)
  assert.equal(alive(worker.child.pid!), false)
})

test('killing the actual CLI outer launcher ends the router, worker and command tree', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('one')
  f.http.close()
  await f.closed
  const entry = resolve(import.meta.dirname, '../../src/cli.ts')
  const child = spawn(process.execPath, [entry, 'start', '--local', '--port', new URL(f.url).port], { windowsHide: true })
  const closed = once(child, 'close')
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stderr.resume()
  let outer: number | undefined
  try {
    await until(() => /Listening on http:\/\/127\.0\.0\.1:\d+/.test(output))
    f.move(output.trim().split(' ').at(-1)!)
    const launcher = (await processes([child.pid!])).find(p => p.Name === 'launcher.exe')
    assert.ok(launcher && launcher.ParentProcessId === child.pid)
    outer = launcher.ProcessId
    const router = (await f.list('status')).router.pid
    await a.ok('pc_exec', tree)
    const pids = await commandPids(f.project)
    const inner = (await processes([router])).find(p => p.Name === 'launcher.exe')
    assert.ok(inner)
    const worker = (await processes([inner.ProcessId])).find(p => p.Name === 'node.exe')
    assert.ok(worker)
    const chain = [router, inner.ProcessId, worker.ProcessId, ...pids]
    assert.ok(chain.every(alive))
    process.kill(outer)
    outer = undefined
    await until(() => chain.every(pid => !alive(pid)))
  } finally {
    if (outer && alive(outer)) process.kill(outer)
    if (!outer && child.exitCode === null && !output) child.kill()
    await closed
  }
  assert.match(readFileSync(join(f.home, 'engine.jsonl'), 'utf8'), /Router exited/)
})

test('a fresh heartbeat without a seen count does not acknowledge stop', async t => {
  const f = await engine(t)
  f.http.close()
  await f.closed
  const db = openDatabase()
  const owner = await mark(markPrefix(f.home) + 'router-' + db.prepare('SELECT boot FROM router').get()!.boot)
  try {
    db.exec('UPDATE router SET heartbeat=started')
    assert.equal((await f.list('status')).router.live, true)
    assert.equal(await f.run('stop'), 'requested: 1\nseen: no\ndone: timed out')
  } finally { owner.close(); db.close() }
})

test('a successful helper cannot confirm or strand a still-live launcher', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('starting')
  await a.ok('pc_read', read)
  const worker = a.worker()!
  // Let the helper empty a different disposable job while the real launcher is still alive.
  const name = randomUUID()
  const other = spawn(launcher, ['--job-name', name, '--', process.execPath, '-e',
    'console.log("ready");setInterval(()=>{},1000)'], { windowsHide: true })
  const closed = once(other, 'close')
  try {
    await once(other.stdout, 'data')
    worker.jobName = name
    const stop = f.run('stop')
    await closed
    await until(() => !alive(worker.child.pid!), 3000)
    assert.match(await stop, /done: 1 workers ended but not confirmed/)
  } finally {
    if (other.exitCode === null) other.kill()
    if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill()
    await closed
  }
})

test('a worker killed after journal creation before ready can start again', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('first')
  const barrier = join(f.home, 'before-ready')
  const preload = `
    import { writeFileSync } from 'node:fs'
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = function (line, ...rest) {
      if (String(line).includes('"t":"ready"')) {
        writeFileSync(${JSON.stringify(barrier)}, '')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)
      }
      return write(line, ...rest)
    }
  `
  const previous = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
  const first = a.error('pc_read', read, 'worker_lost')
  try {
    await until(() => existsSync(barrier))
    assert.ok(existsSync(join(a.state, 'journal.db')))
    assert.equal((await f.list('grants'))[0].journal, 0)
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
    a.worker()?.child.kill()
    await first
  }
  assert.equal((await a.ok('pc_read', read)).text, 'original')
  assert.equal((await f.list('grants'))[0].journal, 1)
})

test('restart cannot confirm a pending stop from an unclean zero-worker heartbeat', async t => {
  const f = await engine(t)
  f.http.close()
  await f.closed
  const db = openDatabase()
  try {
    // The last published worker count precedes the stop, and the old boot never acknowledged it.
    db.exec("UPDATE router SET heartbeat=started, workers=0; UPDATE numbers SET value=value+1 WHERE name='stop'; INSERT OR IGNORE INTO flags VALUES ('stop')")
    const router = await startRouter({ local:true, port:Number(new URL(f.url).port) })
    try {
      const status = (await f.list('status')).router
      assert.equal(status.completed, 1)
      assert.equal(status.confirmed, 0)
    } finally { router.http.close(); await router.closed }
  } finally { db.close() }
})

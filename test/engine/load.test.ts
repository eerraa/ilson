import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { node } from '../worker/fixture.ts'
import { engine, full, long, read, stall, until } from './fixture.ts'
import { processes } from './processes.ts'

test('24 full-command agents can all start together at the default worker limit', async t => {
  const f = await engine(t, {}, { shells: undefined })
  const connections = [await f.connect(), await f.connect(), await f.connect()]
  const clients = []
  for (const c of connections) {
    for (let i = 0; i < 8; i++) clients.push(await c.add('worker-' + i))
  }
  await Promise.all(clients.map(a => a.ok('pc_read', read)))
  assert.equal(f.workers.size, 24)
  assert.ok(clients.every(a => a.worker()?.state === 'ready'))
  await (await connections[0]!.add('overflow')).error('pc_read', read, 'busy')
})

test('ten agents under mixed load with a stall, two waits and noisy output', async t => {
  const f = await engine(t, { callSeconds: 8 }, { shells: undefined }, true)
  const connections = [await f.connect(), await f.connect()]
  const clients = []
  for (let i = 0; i < 10; i++) {
    const folder = join(f.project, String(i))
    mkdirSync(folder)
    writeFileSync(join(folder, read.path), 'value 0')
    if (i === 0) writeFileSync(join(folder, stall.path), 'a'.repeat(64) + '!')
    clients.push(await connections[Math.floor(i / 5)]!.add('agent-' + i % 5, full, folder))
  }
  f.http.close()
  await f.closed
  const router = fork(new URL('./processes.ts', import.meta.url), ['load-router'], { windowsHide: true })
  const exited = once(router, 'exit')
  try {
    const [address] = await once(router, 'message')
    f.move(address.url)
    const ready = new Map<string, { launcher: number, time: number }>()
    router.on('message', (m: { key: string, launcher: number, time: number }) => ready.set(m.key, m))
    const times: number[] = []
    let busy = 0
    const cold = await Promise.all(clients.map(async a => {
      const start = Date.now()
      await a.ok('pc_read', read)
      await until(() => ready.has(a.key))
      return ready.get(a.key)!.time - start
    }))
    const launchers = clients.map(a => ready.get(a.key)!.launcher)
    const start = performance.now()
    const untilTime = start + 20000
    const work = clients.map(async (a, index) => {
      async function call(name: string, args: object) {
        const retryUntil = performance.now() + 10000
        for (;;) {
          const before = performance.now()
          const result = await a.call(name, args)
          if (index >= 4) times.push(performance.now() - before)
          if (result.error?.code !== 'busy') {
            assert.ok(!result.error, JSON.stringify(result.error))
            return result
          }
          assert.ok(performance.now() < retryUntil, name + ' stayed busy')
          busy++
          await delay(50)
        }
      }
      let n = 0
      while (performance.now() < untilTime) {
        const { version } = await call('pc_read', read)
        await call('pc_glob', { pattern: '*.txt' })
        await call('pc_grep', { pattern: 'value' })
        await call('pc_edit', { ...read, base: version, op: 'edit-' + n,
          edits: [{ old: 'value ' + n, new: 'value ' + (n + 1) }] })
        await call('pc_exec', node('run-' + n, "console.log('ok')"))
        if (!n && index === 0) {
          await a.error('pc_grep', stall, 'deadline')
          return n + 1
        }
        if (!n && (index === 1 || index === 2)) {
          const { job } = await call('pc_exec', long('long'))
          await call('pc_job', { job, waitSeconds: 6 })
          await call('pc_job', { job, cancel: true })
        }
        if (!n && index === 3) {
          await call('pc_exec', node('noise', "process.stdout.write('x'.repeat(20*1024*1024))"))
        }
        if (performance.now() <= untilTime) n++
        await delay(50)
      }
      return n
    })
    const sample = (async () => {
      await delay(2500)
      const rows = await processes(launchers, [router.pid!])
      const mib = (bytes: number) => Math.round(bytes / 1048576 * 10) / 10
      return {
        routerMiB: mib(rows.find(p => p.ProcessId === router.pid!)!.WorkingSetSize),
        workersMiB: launchers.map(id => mib(rows.find(p => p.Name === 'node.exe' && p.ParentProcessId === id)!.WorkingSetSize)),
      }
    })()
    const [rounds, memory] = await Promise.all([Promise.all(work), sample])
    assert.ok(rounds.slice(4).every(n => n > 0))
    times.sort((a, b) => a - b)
    const percentile = (p: number) => Number(times[Math.ceil(times.length * p) - 1]!.toFixed(2))
    console.log('Load ' + JSON.stringify({ durationMs: Math.round(performance.now() - start), coldMs: cold, ...memory,
      rounds, normalCalls: times.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), busy }))
  } finally {
    if (router.connected) router.disconnect()
    await exited
  }
})

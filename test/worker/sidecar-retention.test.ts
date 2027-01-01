// A command leaves small files beside its output: a start mark, a ring note, the record of a saved script output.
// Another program may hold one of them at the moment it should go.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call } from '../../src/worker/protocol.ts'
import { scriptOutput } from '../../src/worker/script-output.ts'
import { fixture, limits } from './fixture.ts'

// Really opened without sharing, as a virus scanner or a backup does.
async function holding<T>(path: string, run: () => T) {
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
    "$f=[IO.File]::Open($env:HELD,'Open','ReadWrite','None');'held';[Console]::In.ReadLine();$f.Close()"],
  { env: { ...process.env, HELD: path }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  await once(holder.stdout, 'data')
  try { return run() } finally { holder.stdin.end('\n'); await once(holder, 'exit') }
}

test('a start mark that is held neither stops the worker nor stays, and one in use is kept', async t => {
  const f = fixture(t), config = f.configuration({ commands: 'all' }), journal = new Journal(config)
  try {
    const mark = (job: string) => join(f.stateDir, job + '.started')
    const old = randomUUID(), starting = randomUUID()
    writeFileSync(mark(old), '')
    const jobs = await holding(mark(old), () => new Jobs(config, journal))
    assert.ok(existsSync(mark(old)))
    writeFileSync(mark(starting), '')
    jobs.pending.set(starting, { call: new Call(1, Date.now() + 2000), waiting: false, cancelled: false, done: Promise.resolve() })
    jobs.trim()
    assert.deepEqual([old, starting].map(job => existsSync(mark(job))), [false, true])
    jobs.pending.delete(starting)
    jobs.trim()
    assert.equal(existsSync(mark(starting)), false)
  } finally { journal.db.close() }
})

test('a ring note goes after its output, not before', async t => {
  const f = fixture(t), config = f.configuration({ commands: 'all', limits: { ...limits, outputBytes: 10, jobOutputs: 1 } })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const save = (text: string) => {
      const path = join(f.stateDir, randomUUID() + '.out')
      writeFileSync(path, text)
      writeFileSync(path + '.ring', '5')
      return path
    }
    const large = save('x'.repeat(20))
    await holding(large + '.ring', () => jobs.trim())
    assert.deepEqual([existsSync(large), existsSync(large + '.ring')], [false, true])
    const kept = save('abc')
    jobs.trim()
    assert.deepEqual([large + '.ring', kept, kept + '.ring'].map(path => existsSync(path)), [false, true, true])
  } finally { journal.db.close() }
})

test('the record of a saved script output does not outlive it', async t => {
  const f = fixture(t), config = f.configuration({ limits: { ...limits, scriptOutputs: 1 } })
  const save = () => scriptOutput(config, [], 'x'.repeat(2000), 20, 512).scriptOutput + '.script'
  const saved = () => readdirSync(f.stateDir).filter(name => name.includes('.script')).sort()
  const first = save()
  const second = await holding(join(f.stateDir, first + '.bytes'), save)
  assert.deepEqual(saved(), [first + '.bytes', second, second + '.bytes'].sort())
  const third = save()
  assert.deepEqual(saved(), [third, third + '.bytes'])
})

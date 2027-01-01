import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call, hash, schemas } from '../../src/worker/protocol.ts'
import { fixture, launcher, limits, node, shells } from './fixture.ts'

const loop = 'setInterval(()=>{},1000)'
const mark = 'require("fs").appendFileSync("mark","x")'
const create = { path: 'new/file', content: 'hello', mode: 'create', op: 'create' }

async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await done()) return
    await delay(30)
  }
  assert.fail('Condition not met')
}

test('no grant, refused, missing, late permits and taken lock', async t => {
  const { start, root } = fixture(t)
  const reader = await start({ write: false })
  await reader.error('pc_write', create, 'denied')
  await reader.error('pc_exec', node('run', mark), 'denied')
  await reader.stop()
  const w = await start({ commands: 'all' })
  w.controls.permit = () => false
  await w.error('pc_exec', node('run', mark), 'denied')
  await w.error('pc_write', create, 'denied')
  w.controls.permit = () => undefined
  const then = Date.now()
  await w.error('pc_write', { ...create, op: 'silent' }, 'deadline')
  assert.ok(Date.now() - then >= 1900)
  w.controls.permit = () => true
  w.controls.lock = false
  await w.error('pc_write', { ...create, op: 'busy' }, 'busy')
  await w.error('pc_write', { ...create, op: 'late' }, 'deadline', -100)
  assert.equal(existsSync(join(root, 'new')), false)
  assert.equal(existsSync(join(root, 'mark')), false)
})

test('one reservation joins simultaneous attempts and survives restart without replaying createdFolders', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all' })
  const [a, b] = await Promise.all([w.ok('pc_write', create), w.ok('pc_write', create)])
  assert.deepEqual(a.createdFolders, ['new'])
  assert.deepEqual(b, { version: a.version })
  assert.equal(w.messages.filter(m => m.for === 'publish').length, 2)
  writeFileSync(join(root, create.path), 'later')
  assert.deepEqual(await w.ok('pc_write', create), { ...b, earlierRun: true })
  assert.equal(readFileSync(join(root, create.path), 'utf8'), 'later')
  await w.error('pc_write', { ...create, content: 'different' }, 'invalid')
  const command = node('one', mark + '; console.log("one")')
  const results = await Promise.all([w.ok('pc_exec', command), w.ok('pc_exec', command)])
  assert.deepEqual(results[0], results[1])
  assert.match(results[0].output, /one/)
  assert.equal(w.messages.some(m => m.for === 'output'), false)
  await w.stop()
  const next = await start({ commands: 'all' })
  assert.deepEqual(await next.ok('pc_exec', command), { ...results[0], earlierRun: true })
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
  assert.deepEqual(await next.ok('pc_write', create), { ...b, earlierRun: true })
})

test('lost worker leaves an unknown job and startup clears its marker', async t => {
  const { start, root, stateDir } = fixture(t)
  const w = await start({ commands: 'all' })
  const args = { ...node('lost1234', mark + ';' + loop), waitSeconds: 0 }
  const { job } = await w.ok('pc_exec', args)
  await until(() => existsSync(join(root, 'mark')))
  await w.stop()
  const marker = join(stateDir, job + '.started')
  assert.ok(existsSync(marker))
  const next = await start({ commands: 'all' })
  assert.equal(existsSync(marker), false)
  for (let i = 0; i < 2; i++) assert.equal((await next.error('pc_exec', args, 'unknown_outcome')).job, job)
  assert.equal((await next.ok('pc_job', { op: 'lost1234' })).status, 'unknown')
  assert.match(JSON.stringify(await next.error('pc_job', { op: 'never-came' }, 'not_found')), /check the actual files/)
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
  await next.stop()
  const small = await start({ commands: 'all', limits: { ...limits, answerBytes: 128 } })
  assert.equal((await small.ok('pc_job', {})).jobs[0].job, job)
  assert.equal((await small.ok('pc_job', { review: true })).review[0].job, job)
  assert.equal((await small.ok('pc_job', { job })).interrupted, true)
})

test('a write lost at its permit stays unknown in a new incarnation', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  w.controls.permit = () => undefined
  w.send({ t: 'call', id: 'lost', tool: 'pc_write', args: create, deadline: Date.now() + 5000 })
  await until(() => w.messages.some(m => m.for === 'publish'))
  await w.stop()
  const next = await start()
  await next.error('pc_write', create, 'unknown_outcome')
  await next.error('pc_write', { ...create, content: 'other' }, 'invalid')
  assert.equal(existsSync(join(root, 'new')), false)
})

test('uncommittable reservation starts nothing', async t => {
  const { start, root, stateDir } = fixture(t)
  const w = await start({ commands: 'all' })
  const other = new DatabaseSync(join(stateDir, 'journal.db'))
  try {
    other.exec('BEGIN IMMEDIATE')
    await w.error('pc_exec', node('blocked', mark), 'busy')
    await w.error('pc_write', create, 'busy')
    assert.equal(w.messages.some(m => m.t === 'permit'), false)
    assert.equal(existsSync(join(root, 'mark')), false)
    assert.equal(existsSync(join(root, 'new')), false)
  } finally {
    other.close()
  }
})

test('a record opened while others could only read it is written again once they let go', async t => {
  const { start, stateDir } = fixture(t)
  await (await start({ commands: 'all' })).stop()
  chmodSync(join(stateDir, 'journal.db'), 0o444)
  const w = await start({ commands: 'all' })
  await w.error('pc_exec', node('held', mark), 'busy')
  chmodSync(join(stateDir, 'journal.db'), 0o666)
  assert.equal((await w.ok('pc_exec', node('held', mark))).code, 0)
})

test('an end the record cannot take yet stops no other command and is written later', async t => {
  const { start, stateDir } = fixture(t)
  const w = await start({ commands: 'all' })
  const { job } = await w.ok('pc_exec', { ...node('long', loop), waitSeconds: 0 })
  await w.ok('pc_exec', { ...node('short', 'setTimeout(()=>console.log("done"),400)'), waitSeconds: 0 })
  const other = new DatabaseSync(join(stateDir, 'journal.db'))
  try {
    other.exec('BEGIN IMMEDIATE')
    const short = await w.ok('pc_job', { op: 'short', waitSeconds: 5 })
    assert.deepEqual([short.status, short.code, short.output], ['exited', 0, 'done\n'])
    assert.equal((await w.ok('pc_job', { job })).status, 'running')
    other.exec('COMMIT')
    await until(() => other.prepare("SELECT outcome FROM operations WHERE op='short'").get()!.outcome !== null)
  } finally { other.close() }
})

test('a reservation given up while the record is locked leaves its op free, and a full disk is named', t => {
  const { configuration, stateDir } = fixture(t)
  const journal = new Journal(configuration()), other = new DatabaseSync(join(stateDir, 'journal.db'))
  try {
    journal.reserve('one', 'first', 'job')
    other.exec('BEGIN IMMEDIATE')
    journal.release('one')
    assert.equal(journal.get('op', 'one'), undefined)
    assert.deepEqual([...journal.list()], [])
    other.exec('COMMIT')
    journal.reserve('one', 'second')
    assert.equal(journal.get('op', 'one')!.fingerprint, 'second')
    journal.db.exec('PRAGMA max_page_count=' + journal.db.prepare('PRAGMA page_count').get()!.page_count)
    const full = (e: any) => e.code === 'too_large' && /^The disk .* is full/.test(e.message)
    assert.throws(() => journal.reserve('two', 'x'.repeat(20000)), full)
    assert.throws(() => journal.saveStore('', { set: { x: 'x'.repeat(20000) }, delete: [] }), full)
  } finally { other.close(); journal.db.close() }
})

test('a cancelled waiter receives no answer, command continues and can be joined', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all' })
  const args = node('wait', mark + '; setTimeout(()=>console.log("done"),300)')
  w.send({ t: 'call', id: 'waiter', tool: 'pc_exec', args, deadline: Date.now() + 5000 })
  await until(() => existsSync(join(root, 'mark')))
  w.send({ t: 'cancel', id: 'waiter' })
  assert.equal((await w.ok('pc_exec', args)).status, 'exited')
  assert.equal(w.messages.some(m => m.t === 'result' && m.id === 'waiter'), false)
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
})

test('cancellation by op before permission prevents a delayed start', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all' })
  w.controls.permit = m => m.for === 'start' ? undefined : true
  const command = w.ok('pc_exec', node('pending', mark))
  await until(() => w.messages.some(m => m.for === 'start'))
  const result = await w.ok('pc_job', { op: 'pending', cancel: true })
  assert.equal(result.status, 'cancelled')
  assert.equal((await command).job, result.job)
  assert.equal(existsSync(join(root, 'mark')), false)
})

test('command timeout option, missing shell, cwd, and budget shorter than wait', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all' })
  await w.error('pc_exec', { shell: 'bash', script: 'true', op: 'missing' }, 'unsupported')
  await w.ok('pc_write', create)
  const args = { ...node('short', 'console.log(process.cwd()); ' + loop), cwd: 'new', timeoutSeconds: 0.8 }
  const early = await w.ok('pc_exec', args, 350)
  assert.equal(early.status, 'running')
  assert.ok(early.job)
  const done = await w.ok('pc_job', { job: early.job, waitSeconds: 2 })
  assert.equal(done.status, 'timed_out')
  assert.equal(done.output.trim(), join(root, 'new'))
  // Its output stays its own. What to do about the limit stands beside it.
  assert.match(done.note, /new op and a longer timeoutSeconds, up to 14400/)
  assert.deepEqual(Object.keys((await w.ok('pc_job', {})).jobs[0]).filter(key => ['note', 'output'].includes(key)), [])
})

test('a command runs as long as it asks to, four hours at most, and ten minutes when it does not ask', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, commands: 3 } })
  for (const [timeoutSeconds, given] of [[undefined, 600], [3850, 3850], [20000, 14400]] as const)
    assert.equal((await w.ok('pc_exec', { ...node('for' + given, loop), timeoutSeconds, waitSeconds: 0 })).timeoutSeconds, given)
})

test('growing UTF-8 output, byte cursor, repeated cancellation kills grandchild', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all' })
  const script = 'const child=require("child_process").spawn(process.execPath,["-e","' + loop +
    '"],{detached:true,stdio:"ignore",windowsHide:true}); console.log(child.pid);' +
    'setInterval(()=>process.stdout.write("한😀"),80)'
  const first = await w.ok('pc_exec', { ...node('tree', script), waitSeconds: 0.2 })
  assert.equal(first.status, 'running')
  assert.ok(first.job)
  let page = await w.ok('pc_job', { job: first.job, waitSeconds: 0.3 })
  const pid = Number(page.output.split('\n')[0])
  assert.ok(pid > 0)
  process.kill(pid, 0)
  assert.match(page.output, /한😀/)
  const next = await w.ok('pc_job', { job: first.job, cursor: page.nextCursor, waitSeconds: 0.2 })
  assert.match(next.output, /^(한😀)+$/)
  assert.equal(next.nextCursor - page.nextCursor, Buffer.byteLength(next.output))
  await w.error('pc_job', { job: first.job, cursor: next.nextCursor - 1 }, 'invalid')
  page = await w.ok('pc_job', { job: first.job, cancel: true })
  assert.ok(['requested', 'ended'].includes(page.cancellation))
  page = await w.ok('pc_job', { job: first.job, cancel: true, waitSeconds: 2 })
  assert.equal(page.status, 'cancelled')
  assert.equal(page.cancellation, 'ended')
  await until(() => {
    try { process.kill(pid, 0); return false } catch { return true }
  })
})

test('two running slots, timed out launcher, nonzero exit and stripped environment', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all' })
  for (const op of ['a', 'b']) {
    assert.equal((await w.ok('pc_exec', { ...node(op, loop), timeoutSeconds: 1, waitSeconds: 0 })).status, 'running')
  }
  // The third waits for a place, here until the first two are stopped.
  const third = w.ok('pc_exec', node('wait', ''))
  assert.deepEqual((await w.ok('pc_job', {})).jobs.map((j: { op: string }) => j.op), ['wait', 'b', 'a'])
  assert.equal((await w.ok('pc_job', { op: 'a', waitSeconds: 3 })).status, 'timed_out')
  assert.equal((await w.ok('pc_job', { op: 'b', waitSeconds: 3 })).status, 'timed_out')
  assert.equal((await third).code, 0)
  const result = await w.ok('pc_exec', node('c',
    'console.log(process.env.TEST_STRIP,process.env.TEST_KEEP,process.env.TEST_IDENTITY);console.error("err"); process.exit(7)'))
  assert.equal(result.code, 7)
  assert.match(result.output, /undefined keep agent\s+err/)
  await w.error('pc_exec', { ...node('mix', ''), shell: 'bash', script: 'true' }, 'invalid')
})

test('a command that waits for a place is found by its op, and once cancelled it never runs', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, commands: 1 } })
  await w.ok('pc_exec', { ...node('first', loop), waitSeconds: 0 })
  const args = node('second', mark)
  const [second, third, fourth] = [w.ok('pc_exec', args), w.ok('pc_exec', node('third', mark)), w.error('pc_exec', node('fourth', mark), 'busy', 1500)]
  const { job, ...waiting } = await w.ok('pc_job', { op: 'second' })
  assert.deepEqual(waiting, { status: 'running', note: 'Waiting for another command to end. Nothing has run yet.' })
  const ended = { job, status: 'cancelled', note: 'Cancelled before it started. Nothing ran.' }
  assert.deepEqual(await w.ok('pc_job', { op: 'second', cancel: true }), { ...ended, cancellation: 'ended' })
  assert.deepEqual(await second, ended)
  // Its call gives up, and whoever waits for it learns that nothing ran.
  assert.match((await w.error('pc_job', { op: 'fourth', waitSeconds: 5 }, 'not_found')).message, /Nothing ran/)
  await fourth
  await w.ok('pc_job', { op: 'first', cancel: true, waitSeconds: 5 })
  assert.equal((await third).code, 0)
  assert.deepEqual(await w.ok('pc_exec', args), { ...ended, earlierRun: true })
  assert.deepEqual((await w.ok('pc_job', {})).jobs[1], { op: 'second', job, status: 'cancelled' })
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
})

test("commands find Ilson's own rg by name, behind the owner's PATH; a named command does not get it", { skip: !shells.powershell }, async t => {
  const { start, root } = fixture(t)
  writeFileSync(join(root, 'a.txt'), 'needle')
  // As on a PC without ripgrep, whatever this one has.
  const w = await start({ commands: 'all', shells }, false, { PATH: join(process.env.SystemRoot!, 'System32') })
  const found = await w.ok('pc_exec', { op: 'rg', program: 'rg', args: ['-l', 'needle'] })
  assert.deepEqual([found.code, found.output.trim()], [0, 'a.txt'])
  const shell = await w.ok('pc_exec', { op: 'shell', shell: 'powershell', script: 'rg -c needle; ($env:PATH -split ";")[-1]' })
  assert.deepEqual(shell.output.trim().split(/\r?\n/), ['a.txt:1', join(dirname(launcher), 'tools')])
})

test('named command fixed arguments, cwd and minimal environment', async t => {
  const { start, root, stateDir } = fixture(t)
  const args = ['-e', 'console.log(JSON.stringify([process.argv.slice(1),process.cwd(),process.env]))', 'fixed']
  const env = { TEST_EXTRA: 'yes=ok' }
  const w = await start({ commands: 'named', programs: [{ name: 'only', path: process.execPath, args, env }] },
    false, { PATH: 'sentinel-path', TEMP: 'sentinel-temp', USERPROFILE: 'sentinel-profile', TEST_KEEP: 'sentinel-keep' })
  const cmd = { op: 'named', program: 'only', args: ['user arg"', '& echo bad'] }
  for (const patch of [{ program: process.execPath }, { cwd: 'sub' }]) {
    await w.error('pc_exec', { ...cmd, ...patch }, 'denied')
  }
  await w.error('pc_exec', { op: 'script', script: 'true', shell: 'bash' }, 'denied')
  const r = await w.ok('pc_exec', cmd)
  const [argv, cwd, actual] = JSON.parse(r.output)
  assert.deepEqual(argv, ['fixed', ...cmd.args])
  assert.equal(cwd, root)
  assert.doesNotMatch(r.output, /sentinel/)
  assert.deepEqual(actual, { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive,
    PATH: join(process.env.SystemRoot!, 'System32'), TEMP: join(stateDir, 'tmp'), TMP: join(stateDir, 'tmp'),
    TEST_IDENTITY: 'agent', ...env })
  assert.ok(statSync(actual.TEMP).isDirectory())
})

test('file-only and direct-program workers skip both probes, then each first shell use shares one probe',
  { skip: !shells.bash || !shells.powershell }, async t => {
    const { start, root, folder } = fixture(t)
    const log = join(folder, 'probes')
    const preload = [
      'import child from "node:child_process"',
      'import { syncBuiltinESMExports } from "node:module"',
      'import { appendFileSync } from "node:fs"',
      'for (const key of ["execFile", "execFileSync"]) {',
      '  const run = child[key]',
      '  child[key] = (file, args, ...rest) => {',
      '    if (args.includes("--version") || args.includes("-Command"))',
      '      appendFileSync(' + JSON.stringify(log) + ', args[0] + "\\n")',
      '    return run(file, args, ...rest)',
      '  }',
      '}',
      'syncBuiltinESMExports()',
    ].join('\n')
    const env = { NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64') }
    writeFileSync(join(root, 'file'), 'ok')
    const files = await start({ commands: 'all', shells }, false, env)
    await files.ok('pc_read', { path: 'file' })
    await files.stop()
    assert.equal(existsSync(log), false)
    const w = await start({ commands: 'all', shells }, false, env)
    await w.ok('pc_read', { path: 'file' })
    await w.ok('pc_exec', node('direct', ''))
    assert.equal(existsSync(log), false)
    const seen = []
    for (const shell of ['powershell', 'bash'] as const) {
      const args = { op: shell, shell, script: 'echo ok' }
      const [first, joined] = await Promise.all([w.ok('pc_exec', args), w.ok('pc_exec', args)])
      assert.equal(first.job, joined.job)
      assert.match(first.shellVersion, /\d+\.\d+/)
      assert.equal(first.output.trim(), 'ok')
      const next = await w.ok('pc_exec', { ...args, op: shell + '2' })
      assert.equal(next.shellVersion, first.shellVersion)
      seen.push(shells[shell])
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), seen)
    }
  })

test('unresolved notices respect review access and leave room for the output handle', async t => {
  const { configuration, start } = fixture(t)
  const checkEdit = (journal: Journal, status: string) => {
    const { review } = new Jobs(configuration(), journal).review(undefined, new Call(1, Date.now() + 5000))
    const expected = { op: 'lost', path: 'file', status }
    assert.deepEqual(journal.edits(256).edits, [expected])
    assert.deepEqual(review, [{ ...expected, current: 'unknown' }])
  }
  const old = new Journal(configuration())
  try {
    old.reserve('lost', 'edit', undefined, undefined, undefined, 'file')
    checkEdit(old, 'pending')
    assert.equal(old.unresolved(true, true), false)
    old.saveStore('', { set: {}, delete: [] })
  } finally { old.db.close() }
  const next = new Journal(configuration())
  try {
    checkEdit(next, 'unknown')
    assert.equal(next.unresolved(false, false), false)
    assert.equal(next.unresolved(false, true), false)
    assert.equal(next.unresolved(true, false), true)
  } finally { next.db.close() }
  const w = await start({ limits: { ...limits, answerBytes: 160 } })
  const reply = await w.ok('pc_code', { script: 'return "x".repeat(1000)' })
  assert.deepEqual(reply.recovery, { restarted: true, unresolved: true })
  assert.ok(reply.scriptOutput)
  assert.ok(Buffer.byteLength(JSON.stringify({ calls: [], ...reply })) <= 160)
})

test('an expired shell probe cannot reserve an op and unavailable probes are cached', async t => {
  const { configuration } = fixture(t)
  const config = configuration({ commands: 'all', shells: { powershell: null, bash: process.execPath } })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const args = schemas.pc_exec.parse({ op: 'retry', shell: 'powershell', script: '' })
    const call = new Call(1, Date.now() + 5000)
    await assert.rejects(jobs.version('powershell', call), { code: 'unsupported' })
    const cached = jobs.versions.powershell
    assert.ok(cached)
    await assert.rejects(jobs.version('powershell', call), { code: 'unsupported' })
    assert.equal(jobs.versions.powershell, cached)
    const probe = Promise.withResolvers<string>()
    jobs.versions.bash = probe.promise
    const pending = jobs.version('bash', call)
    call.end = Date.now() - 1
    probe.resolve('1.2')
    await assert.rejects(pending, { code: 'deadline' })
    assert.equal(journal.get('op', args.op), undefined)
  } finally { journal.db.close() }
})

for (const shell of ['powershell', 'bash'] as const) {
  test(shell + ' emits UTF-8 and has a version', { skip: !shells[shell] && shell + ' not installed at test path' }, async t => {
    const { start } = fixture(t)
    const w = await start({ commands: 'all', shells })
    const script = shell === 'bash' ? 'printf "안녕 😀"' : 'Write-Output "안녕 😀"'
    const result = await w.ok('pc_exec', { shell, script, op: 'unicode' })
    assert.equal(result.shell, shell)
    assert.match(result.shellVersion, /\d+\.\d+/)
    assert.equal(result.output.trim(), '안녕 😀')
    assert.equal(result.code, 0)
  })
}

test('PowerShell runs with text output while its op keeps the earlier fingerprint', async t => {
  const { configuration, root } = fixture(t)
  const program = 'C:\\pwsh.exe'
  const config = configuration({ commands: 'all', shells: { powershell: program, bash: null } })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const script = 'Write-Output "안녕"'
    const plan = jobs.prepare(schemas.pc_exec.parse({ op: 'ps', shell: 'powershell', script }))
    const encoded = Buffer.from('[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n' +
      script, 'utf16le').toString('base64')
    const earlier = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
    assert.deepEqual(plan.argv.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand'])
    assert.match(Buffer.from(plan.argv.at(-1)!, 'base64').toString('utf16le'), /^param\(.*\);Write-Output "안녕"$/)
    assert.equal(plan.fingerprint, hash(JSON.stringify(['pc_exec', root, '.', 'powershell', undefined, program, earlier, 600])))
    const direct = jobs.prepare(schemas.pc_exec.parse({ op: 'direct', program: 'tool', args: ['-OutputFormat'] }))
    assert.deepEqual(direct.argv, ['-OutputFormat'])
  } finally { journal.db.close() }
})

// These must come first in a script. Each runs as if PowerShell had got it directly.
const prologues = [
  ['using', '# note\r\nusing namespace System.Text; using namespace System.IO\r\n[Encoding]::UTF8.GetString([byte[]]@(79,75)); [Path]::Combine("a","b")', 0, /^OK\r?\na\\b\r?\n$/],
  ['param', '#requires -Version 5.1\n<# (a) #>\n[CmdletBinding()]\nparam([string]$Name = "기대")\nWrite-Output "NAME=$Name"; exit 4', 4, /^NAME=기대\r?\n$/],
  ['both', 'using namespace System.IO\nparam(\n  $a = "x)" # one\n)\nbegin { [Path]::GetFileName("b/$a") } process { } end { "끝" }', 0, /^x\)\r?\n끝\r?\n$/],
  ['none', 'param( )\n"값"; Get-Item missing-ilson -ErrorAction Ignore', 1, /^값\r?\n$/],
  ['comment', "using namespace System.Text # it's UTF-8\nusing namespace System.IO <# {\n#>\n[Encoding]::UTF8.WebName", 0, /^utf-8\r?\n$/],
  ['own', "[OutputType([string[]])]\nparam([string]$OutputEncoding = 'utf8')\n$OutputEncoding", 0, /^utf8\r?\n$/],
] as const

test('PowerShell 7 errors arrive as plain text with exit codes, stdout and UTF-8 intact', { skip: !shells.powershell }, async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all', shells })
  for (const [op, script, code, out, err = null] of [
    ...prologues,
    ['missing', 'Get-Item "없는-파일-ilson"; exit 3', 3, null, /Get-Item:[\s\S]*없는-파일-ilson/],
    ['nonfatal', 'Write-Error "오류 😀"; Write-Output "after 안녕"', 0, /after 안녕/, /Write-Error:[\s\S]*오류 😀/],
    ['thrown', 'throw "던짐 한"', 1, null, /던짐 한/],
    ['clean', 'Write-Output "안녕 😀"; exit 0', 0, /^안녕 😀\r?\n$/, null],
  ] as const) {
    const r = await w.ok('pc_exec', { op, shell: 'powershell', script })
    assert.equal(r.code, code, JSON.stringify(r))
    assert.doesNotMatch(r.output, /CLIXML|<Objs|_x000D_|_x001B_/)
    if (out) assert.match(r.output, out)
    if (err) assert.match(r.output, err)
  }
})

test('cmd.exe named with forward slashes runs the command it was given', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all' })
  const program = join(process.env.SystemRoot!, 'System32', 'cmd.exe').replaceAll('\\', '/')
  const ran = await w.ok('pc_exec', { op: 'slashes', program, args: ['/c', 'echo', 'ready'], waitSeconds: 10 })
  assert.deepEqual([ran.code, String(ran.output).trim()], [0, 'ready'])
  assert.equal(existsSync(join(root, '.exe')), false)
})

const legacyPowerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
test('Windows PowerShell 5.1 keeps exit codes and UTF-8 output', { skip: !existsSync(legacyPowerShell) }, async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all', shells: { powershell: legacyPowerShell, bash: null } })
  const ok = await w.ok('pc_exec', { op: 'ok', shell: 'powershell', script: 'Write-Output "안녕 😀"' })
  assert.match(ok.shellVersion, /^5\.1\b/)
  assert.equal(ok.code, 0)
  assert.match(ok.output, /안녕 😀/)
  const failed = await w.ok('pc_exec', { op: 'failed', shell: 'powershell', script: 'throw "던짐 한"' })
  assert.equal(failed.code, 1)
  assert.match(failed.output, /던짐 한/)
  for (const [op, script, code, out] of prologues) {
    const r = await w.ok('pc_exec', { op, shell: 'powershell', script })
    // This edition reports its progress as CLIXML.
    const text = r.output.replace(/#< CLIXML\r\n|<Objs [\s\S]*/g, '')
    assert.deepEqual([r.code, out.test(text)], [code, true], JSON.stringify(r))
  }
})

test('bounded output pages and oldest-first removal leave job status', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, answerBytes: 512, outputBytes: 1500 } })
  const first = await w.ok('pc_exec', node('big', 'process.stdout.write("😀한".repeat(200))'))
  let page = first, text = first.output
  while (page.more) {
    page = await w.ok('pc_job', { job: first.job, cursor: page.nextCursor })
    text += page.output
  }
  assert.equal(text, '😀한'.repeat(200))
  const second = await w.ok('pc_exec', node('next', 'process.stdout.write("y".repeat(200))'))
  assert.equal(second.output.length, 200)
  const previous = await w.ok('pc_job', { op: 'big' })
  assert.equal(previous.outputRemoved, true)
  assert.equal(previous.status, 'exited')
})

test('a partial UTF-8 write is held until the remaining bytes arrive', async t => {
  const { root, start } = fixture(t)
  const w = await start({ commands: 'all' })
  const script = 'const fs=require("fs"), bytes=Buffer.from("😀"); fs.writeSync(1,bytes.subarray(0,2));' +
    'fs.writeFileSync("part",""); const timer=setInterval(()=>{if(fs.existsSync("go")){' +
    'clearInterval(timer); fs.writeSync(1,bytes.subarray(2))}},20)'
  const { job } = await w.ok('pc_exec', { ...node('partial', script), waitSeconds: 0 })
  await until(() => existsSync(join(root, 'part')))
  const first = await w.ok('pc_job', { job })
  assert.equal(first.output, '')
  assert.equal(first.nextCursor, 0)
  writeFileSync(join(root, 'go'), '')
  const last = await w.ok('pc_job', { job, cursor: first.nextCursor, waitSeconds: 2 })
  assert.equal(last.output, '😀')
  assert.equal(last.nextCursor, 4)
})

test('running jobs drain both pipes within the per-job and agent byte caps', async t => {
  const { start, stateDir, root } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, jobOutputBytes: 4096, outputBytes: 5000 } })
  const jobs = []
  for (const op of ['a', 'b']) {
    const script = 'const fs=require("fs"); for(let i=0;i<64;i++)fs.writeSync(1+i%2,Buffer.alloc(65536,65));' +
      'fs.writeFileSync("' + op + '","");' + loop
    const { job } = await w.ok('pc_exec', { ...node(op, script), waitSeconds: 0 })
    jobs.push(job)
    await until(() => existsSync(join(root, op)))
  }
  const sizes = jobs.map(job => statSync(join(stateDir, job + '.out')).size)
  assert.deepEqual(sizes, [4096, 904])
  assert.equal(sizes.reduce((a, b) => a + b), 5000)
  for (const [i, job] of jobs.entries()) {
    const running = await w.ok('pc_job', { job })
    assert.equal(running.status, 'running')
    assert.equal(running.outputTruncated, true)
    assert.equal(running.output.length, sizes[i])
  }
  for (const job of jobs) {
    const done = await w.ok('pc_job', { job, cancel: true, waitSeconds: 2 })
    assert.equal(done.outputTruncated, true)
    assert.equal(done.status, 'cancelled')
  }
})

test('launcher enforces a one-second deadline while the worker event loop is blocked', async t => {
  const { configuration, root } = fixture(t)
  const config = configuration({ commands: 'all' })
  const journal = new Journal(config)
  const jobs = new Jobs(config, journal)
  const call = new Call(1, Date.now() + 5000)
  call.permit = async () => {}
  const args = schemas.pc_exec.parse({ ...node('blocked',
    'require("fs").writeFileSync("pid",String(process.pid));' + loop), timeoutSeconds: 1 })
  const plan = jobs.prepare(args)
  journal.reserve(args.op, plan.fingerprint, 'blocked')
  try {
    await jobs.start(args, 'blocked', plan, call)
    const live = jobs.live.get('blocked')!
    await until(() => existsSync(join(root, 'pid')))
    const pid = Number(readFileSync(join(root, 'pid'), 'utf8'))
    assert.ok(pid > 0)
    process.kill(pid, 0)
    // The worker timer cannot run until after the independent lifetime check.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    await live.done
    assert.equal(live.child.exitCode, 124)
    assert.equal(jobs.status(journal.get('op', args.op)!).status, 'timed_out')
  } finally {
    for (const live of jobs.live.values()) {
      jobs.stop(live, 'cancelled')
      await live.done
    }
    journal.db.close()
  }
})

test('plain ASCII runs preserve forward and tail boundaries across JSON escapes and Unicode', async t => {
  const { configuration, stateDir } = fixture(t)
  const config = configuration()
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const data = Buffer.from(('abc'.repeat(83) + '"\\\n\t\0한😀' + 'XYZ'.repeat(49)).repeat(150))
    writeFileSync(join(stateDir, 'mixed.out'), data)
    for (const max of [128, 512, 49152]) {
      config.limits.answerBytes = max
      let at = 0
      do {
        const page = jobs.output({ job: 'mixed', status: 'exited' }, at)
        assert.ok('output' in page && page.nextCursor > at)
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= max)
        assert.equal(page.output, data.toString('utf8', at, page.nextCursor))
        if ('tail' in page && 'tailStart' in page && 'tailEnd' in page) {
          assert.ok(typeof page.tailStart === 'number')
          assert.equal(page.tailEnd, data.length)
          assert.equal(page.tail, data.toString('utf8', page.tailStart))
        } else assert.ok(max === 128 || !page.more)
        at = page.nextCursor
      } while (at < data.length)
      assert.equal(at, data.length)
    }
  } finally { journal.db.close() }
})

test('invalid UTF-8 resumes byte for byte at every output cursor', async t => {
  const { configuration, stateDir } = fixture(t)
  const config = configuration()
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const result = { job: 'a', status: 'exited' }
    const path = join(stateDir, 'a.out')
    const example = Buffer.concat([Buffer.alloc(49070, 97), Buffer.of(0xe2), Buffer.from('😀')])
    for (const data of [example, randomBytes(65536)]) {
      writeFileSync(path, data)
      if (data !== example) config.limits.answerBytes = 512
      let cursor = 0
      do {
        const page = jobs.output(result, cursor)
        assert.ok('nextCursor' in page && page.nextCursor > cursor)
        let expected = ''
        while (cursor < page.nextCursor) {
          let length = 1
          while (length <= 4 && !isUtf8(data.subarray(cursor, cursor + length))) length++
          expected += length > 4 ? '\uFFFD' : data.toString('utf8', cursor, cursor + length)
          cursor += length > 4 ? 1 : length
        }
        assert.equal(cursor, page.nextCursor)
        assert.equal(page.output, expected)
        assert.equal(page.more, cursor < data.length)
      } while (cursor < data.length)
      assert.equal(cursor, data.length)
    }
    writeFileSync(path, Buffer.of(0xf4, 0x90, 0xe0, 0x80, 0xed, 0xa0, 0xf0, 0x90))
    const page = jobs.output({ ...result, status: 'running' }, 0)
    assert.ok('output' in page)
    assert.equal(page.output, '\uFFFD'.repeat(6))
    assert.equal(page.nextCursor, 6)
    assert.throws(() => jobs.output({ ...result, status: 'running' }, 7), { code: 'invalid' })
  } finally { journal.db.close() }
})

test('start follows preparation and pending and live cancellations need their own permit', async t => {
  const { start, stateDir } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, commands: 1 } })
  w.controls.permit = m => m.for === 'start' ? undefined : m.for !== 'cancel'
  const command = w.ok('pc_exec', { ...node('one', loop), waitSeconds: 0 })
  await until(() => w.messages.some(m => m.for === 'start'))
  assert.ok(readdirSync(stateDir).some(s => s.endsWith('.out')))
  const query = { op: 'one', cancel: true, waitSeconds: 2 }
  await w.error('pc_job', query, 'denied')
  const { id, seq } = w.messages.find(m => m.for === 'start')!
  w.send({ t: 'permit', id, seq, ok: true })
  const started = await command
  assert.equal(started.status, 'running')
  await until(() => existsSync(join(stateDir, started.job + '.started')))
  await w.error('pc_job', query, 'denied')
  assert.equal((await w.ok('pc_job', { op: 'one' })).status, 'running')
  const retry = node('two', mark)
  await w.error('pc_exec', retry, 'busy', 1500)
  w.controls.permit = () => true
  assert.equal((await w.ok('pc_job', query)).status, 'cancelled')
  assert.equal((await w.ok('pc_exec', retry)).status, 'exited')
})

test('failed_to_start says why without launcher diagnostics and local executable paths', async t => {
  const { start, folder } = fixture(t)
  const path = join(folder, 'placeholder.exe')
  writeFileSync(path, 'invalid')
  const direct = spawnSync(launcher, ['--', path], { encoding: 'utf8', windowsHide: true })
  assert.equal(direct.status, 126)
  assert.equal(direct.stderr.trim(), 'launcher: cannot start program')
  const w = await start({ commands: 'named', programs: [{ name: 'sample', path, args: [] }, { name: 'gone', path: join(folder, 'gone.exe'), args: [] }] })
  for (const [program, why] of [['sample', 'is not a Windows program'], ['gone', 'does not exist']] as const) {
    const result = await w.ok('pc_exec', { program, args: [], op: program })
    assert.match(result.job, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.deepEqual(result, { job: result.job, status: 'failed_to_start', note: `The file of ${program} ${why}.` })
    assert.deepEqual(await w.ok('pc_job', { op: program }), result)
    assert.deepEqual(await w.ok('pc_job', { job: result.job }), result)
  }
})

test('a program that does not start says why, and what to start instead', async t => {
  const { start, folder, root } = fixture(t)
  const sub = join(root, 'sub'), tools = join(folder, 'tools')
  for (const path of [sub, tools, join(sub, 'folder')]) mkdirSync(path)
  copyFileSync(process.execPath, join(sub, 'mine.exe'))
  writeFileSync(join(sub, 'cut.exe'), readFileSync(launcher).subarray(0, 4096))
  for (const path of [join(sub, 'build'), join(sub, 'build.bat'), join(tools, 'pack'), join(tools, 'pack.cmd')]) writeFileSync(path, '@echo %*')
  // Reading from this one would never end, and the command with it.
  const pipe = '\\\\.\\pipe\\ilson-' + randomBytes(8).toString('hex'), server = createServer(socket => socket.unref()).listen(pipe).unref()
  await once(server, 'listening')
  t.after(() => server.close())
  const w = await start({ commands: 'all' }, false, { PATH: process.env.PATH + ';' + tools })
  let op = 0
  const run = (program: string, args: string[]) => w.ok('pc_exec', { program, args, cwd: 'sub', op: String(op++), waitSeconds: 20 })
  for (const [program, why, args = []] of [
    ['no-such.exe', 'no-such.exe is not on PATH.'],
    ['mine.exe', 'mine.exe is not on PATH. It is in the working folder: start it as .\\mine.exe'],
    ['mine', 'mine is not on PATH. It is in the working folder: start it as .\\mine.exe'],
    ['pack', 'pack is not on PATH. Start pack.cmd instead.'],
    ['.\\no-such.exe', '.\\no-such.exe does not exist in the working folder.'],
    [join(sub, 'no-such.exe'), join(sub, 'no-such.exe') + ' does not exist.'],
    ['.\\folder', '.\\folder is a folder.'],
    ['.\\build', '.\\build is not a Windows program. Start .\\build.bat instead.'],
    ['.\\cut.exe', '.\\cut.exe is there, but Windows refused to start it. ' +
      'It may need administrator rights or be in use, blocked, damaged or made for another processor.'],
    ['pack.cmd', 'An argument of a .bat or .cmd file cannot contain a line break.', ['a\nb']],
    [pipe, pipe + ' is not a Windows program.'],
  ] as [string, string, string[]?][]) {
    const result = await run(program, args)
    assert.deepEqual(result, { job: result.job, status: 'failed_to_start', note: why })
    assert.deepEqual(await w.ok('pc_job', { job: result.job }), result)
  }
  for (const [program, output] of [['.\\mine.exe', process.version], ['.\\build.bat', '-v'], ['pack.cmd', '-v']] as const) {
    const result = await run(program, ['-v'])
    assert.deepEqual([result.status, result.code, result.output.trim()], ['exited', 0, output])
  }
})

test('refused starts release the op and remove the output before retry', async t => {
  const { start, stateDir, root } = fixture(t)
  const w = await start({ commands: 'all' })
  const args = node('retry', mark)
  w.controls.permit = () => false
  await w.error('pc_exec', args, 'denied')
  assert.deepEqual(readdirSync(stateDir).filter(s => s.endsWith('.out')), [])
  await w.error('pc_job', { op: args.op }, 'not_found')
  assert.deepEqual((await w.ok('pc_job', {})).jobs, [])
  w.controls.permit = () => true
  await w.error('pc_exec', { ...args, cwd: 'missing' }, 'not_found')
  assert.equal((await w.ok('pc_exec', args)).code, 0)
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
})

test('exit 126 preserves output and one effect across job lookup and replay', async t => {
  const { start, stateDir, root } = fixture(t)
  const w = await start({ commands: 'all' })
  const args = node('once', mark + ';console.log("ran");process.exitCode=126')
  const result = await w.ok('pc_exec', args)
  assert.equal(result.status, 'exited')
  assert.equal(result.code, 126)
  assert.equal(result.output.trim(), 'ran')
  assert.deepEqual(await w.ok('pc_job', { op: args.op }), result)
  assert.deepEqual(await w.ok('pc_exec', args), { ...result, earlierRun: true })
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
  assert.equal(existsSync(join(stateDir, result.job + '.started')), false)
})

test('the launchers need no Visual C++ runtime, which a new Windows lacks', () => {
  for (const name of ['launcher.exe', 'logon.exe'])
    assert.doesNotMatch(readFileSync(join(dirname(launcher), name)).toString('latin1'), /vcruntime\d|msvcp\d/i, name)
})

test('launcher creates a fresh start marker only and fails if it exists', t => {
  const { stateDir } = fixture(t)
  const path = join(stateDir, 'job.started')
  const run = (program: string) => spawnSync(launcher, ['--started', path, '--', program, '-e', ''], {
    windowsHide: true, encoding: 'utf8', timeout: 3000,
  })
  assert.equal(run(join(stateDir, 'missing.exe')).status, 126)
  assert.equal(existsSync(path + '.failed'), true)
  unlinkSync(path + '.failed')
  assert.equal(existsSync(path), false)
  assert.equal(run(process.execPath).status, 0)
  assert.equal(existsSync(path), true)
  writeFileSync(path, 'first')
  const failed = run(process.execPath)
  assert.equal(failed.status, 126)
  assert.equal(failed.stderr.trim(), 'launcher: cannot start program')
  assert.equal(readFileSync(path, 'utf8'), 'first')
  assert.equal(existsSync(path + '.failed'), false)
})

test('cancel past the end returns an empty page at the output length', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all' })
  const { job } = await w.ok('pc_exec', { ...node('cancel', 'process.stdout.write("abc");' + loop), waitSeconds: 0 })
  await until(async () => (await w.ok('pc_job', { job })).output === 'abc')
  const result = await w.ok('pc_job', { job, cancel: true, cursor: 999, waitSeconds: 2 })
  assert.equal(result.cancellation, 'ended')
  assert.equal(result.output, '')
  assert.equal(result.nextCursor, 3)
  assert.equal(result.more, false)
  assert.equal((await w.ok('pc_job', { job })).status, 'cancelled')
})

test('a missing launcher leaves no job or output and a retry can start', async t => {
  const { folder, start, stateDir } = fixture(t)
  const copy = join(folder, 'launcher.exe')
  copyFileSync(launcher, copy)
  const w = await start({ commands: 'all', launcher: copy })
  unlinkSync(copy)
  const args = node('retry', mark)
  await w.error('pc_exec', args, 'not_found')
  assert.deepEqual(readdirSync(stateDir).filter(name => name.endsWith('.out')), [])
  await w.error('pc_job', { op: args.op }, 'not_found')
  copyFileSync(launcher, copy)
  assert.equal((await w.ok('pc_exec', args)).status, 'exited')
})

test('a killed launcher without a start marker has unknown status', async t => {
  const { start, stateDir } = fixture(t)
  const w = await start({ commands: 'all' })
  const { job } = await w.ok('pc_exec', { ...node('ambiguous', loop), waitSeconds: 0 })
  const marker = join(stateDir, job + '.started')
  await until(() => existsSync(marker))
  unlinkSync(marker)
  const ambiguous = await w.ok('pc_job', { job, cancel: true, waitSeconds: 2 })
  assert.equal(ambiguous.status, 'unknown')
  assert.equal(ambiguous.interrupted, undefined)
  await w.stop()
  const next = await start({ commands: 'all' })
  const prior = await next.ok('pc_job', { job })
  assert.equal(prior.status, 'unknown')
  assert.equal(prior.interrupted, undefined)
})

// pi packages/coding-agent/test/windows-shell-config.test.ts, through our real launcher.
for (const [op, script, code, expected] of [
  ...[4000, 4200, 10000].map(n => ['long' + n, "printf 'START\\n'; # " + 'a '.repeat(n) + "\nprintf 'DONE\\n'", 0, /^START\nDONE\n$/] as const),
  ['lines', 'true\nfalse', 1, /^$/],
  ['dash', '--', 127, /--: command not found/],
] as const) {
  test('Git Bash transports ' + op, { skip: !shells.bash }, async t => {
    const { start } = fixture(t)
    const w = await start({ commands: 'all', shells: { powershell: null, bash: shells.bash } })
    const r = await w.ok('pc_exec', { op, script, shell: 'bash' })
    assert.equal(r.code, code, JSON.stringify([r.code, r.output]))
    assert.match(r.output, expected)
  })
}

test('Bash unsets the carrier, bounds it before launch and fingerprints the original', { skip: !shells.bash }, async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all', shells }, false, { ilson_bash_command: 'collision' })
  const op = 'carrier', shell = 'bash'
  await w.error('pc_exec', { op, shell, script: 'x'.repeat(32001) }, 'invalid')
  const script = 'printf "%s" "${ILSON_BASH_COMMAND-unset}"; env | grep -c "^ILSON_BASH_COMMAND="'
  const args = { op, shell, script: script.padEnd(32000) }
  const first = await w.ok('pc_exec', args)
  assert.equal(first.output, 'unset0\n')
  assert.deepEqual(await w.ok('pc_exec', args), { ...first, earlierRun: true })
  await w.error('pc_exec', { ...args, script: 'true' }, 'invalid')
})

for (const jobOutputBytes of [200000, 4097]) {
  test('live and finished log tail, original byte cursors, replay and facts with quota ' + jobOutputBytes, async t => {
    const { start, root, stateDir } = fixture(t)
    const options = { commands: 'all', limits: { ...limits, answerBytes: 1024, jobOutputBytes } } as const
    let w = await start(options)
    const script = 'const fs=require("fs");fs.writeSync(1,"HEAD"+"😀한".repeat(12000)+"WAIT");' +
      'fs.writeFileSync("ready","");const t=setInterval(()=>{if(fs.existsSync("go")){' +
      'clearInterval(t);fs.writeSync(1,"한😀".repeat(6000)+"\\nFAIL 😀\\n");process.exitCode=5}},20)'
    const args = { ...node('log', script), timeoutSeconds: 20, waitSeconds: 0 }
    const { job } = await w.ok('pc_exec', args)
    const first = 'HEAD' + '😀한'.repeat(12000) + 'WAIT'
    const path = join(stateDir, job + '.out')
    await until(() => existsSync(join(root, 'ready')) && statSync(path).size === Math.min(Buffer.byteLength(first), jobOutputBytes))
    async function verify(page: Record<string, any>, text: string) {
      const data = Buffer.from(text)
      assert.equal(page.totalBytes, data.length)
      assert.equal(page.keptBytes + page.droppedBytes, data.length)
      assert.equal(page.timeoutSeconds, 20)
      assert.ok(page.elapsedSeconds >= 0)
      assert.equal(page.more, true)
      assert.ok(page.output.startsWith('HEAD'))
      assert.equal(page.tailEnd, data.length)
      assert.equal(page.tail, data.toString('utf8', page.tailStart))
      assert.ok(page.tail.length > 0 && !page.tail.includes('�'))
      let joined = ''
      let next = await w.ok('pc_job', { job, cursor: 0 })
      for (;;) {
        joined += next.output
        if (!next.more) break
        const cursor = next.nextCursor
        next = await w.ok('pc_job', { job, cursor })
        assert.ok(next.nextCursor > cursor)
      }
      assert.equal(next.nextCursor, data.length)
      if (data.length > jobOutputBytes) {
        const { start, end } = page.droppedRange
        assert.equal(end - start, page.droppedBytes)
        assert.ok(page.keptBytes >= jobOutputBytes - 6 && page.keptBytes <= jobOutputBytes)
        assert.equal(joined, data.toString('utf8', 0, start) + data.toString('utf8', end))
        assert.ok(page.outputTruncated)
      } else {
        assert.equal(joined, text)
        assert.equal(page.droppedBytes, 0)
      }
      assert.ok(!joined.includes('�'))
    }
    const live = await w.ok('pc_job', { job })
    assert.equal(live.status, 'running')
    await verify(live, first)
    writeFileSync(join(root, 'go'), '')
    const done = await w.ok('pc_exec', { ...args, waitSeconds: 3 })
    assert.equal(done.status, 'exited')
    assert.equal(done.code, 5)
    assert.ok(done.elapsedSeconds >= live.elapsedSeconds)
    assert.ok(done.tail.endsWith('\nFAIL 😀\n'))
    await verify(done, first + '한😀'.repeat(6000) + '\nFAIL 😀\n')
    const eof = await w.ok('pc_job', { job, cursor: done.totalBytes })
    assert.equal(eof.output, '')
    assert.ok(eof.tail.endsWith(done.tail))
    // The same answer to pc_exec carries a mark and therefore a little less output.
    assert.equal(done.earlierRun, true)
    const page = await w.ok('pc_job', { op: 'log' })
    assert.ok(page.output.startsWith(done.output) && page.tail.endsWith(done.tail) && !page.truncated)
    assert.equal((await w.ok('pc_job', {})).jobs[0].keptBytes, done.keptBytes)
    await w.stop()
    w = await start(options)
    assert.deepEqual(await w.ok('pc_job', { job }), page)
    assert.deepEqual(await w.ok('pc_exec', args), done)
    assert.ok(!readdirSync(stateDir).some(name => name.endsWith('.ring')))
  })
}

test('an ended command shows a JSON-budgeted tail on its first reply, including a giant last line', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all' })
  const page = await w.ok('pc_exec', node('direct', 'process.stdout.write("\\u0001😀".repeat(25000)+"END")'))
  assert.equal(page.status, 'exited')
  assert.equal(page.tailEnd, 125003)
  assert.match(page.tail, /END$/)
  assert.doesNotMatch(page.tail, /�/)
  assert.equal(Buffer.byteLength(page.tail), page.tailEnd - page.tailStart)
  assert.equal(page.nextCursor, Buffer.byteLength(page.output))
})

test('quota zero reports the full dropped range and never blocks the child', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, jobOutputBytes: 0 } })
  const r = await w.ok('pc_exec', node('zero', 'process.stdout.write("x".repeat(100000))'))
  assert.deepEqual([r.status, r.output, r.nextCursor, r.more, r.keptBytes, r.droppedBytes], ['exited', '', 100000, false, 0, 100000])
  assert.deepEqual(r.droppedRange, { start: 0, end: 100000 })
})

test('worker loss during rotation exposes only the intact prefix', async t => {
  const { start, stateDir } = fixture(t)
  const options = { commands: 'all', limits: { ...limits, jobOutputBytes: 1024 } } as const
  const w = await start(options)
  const { job } = await w.ok('pc_exec', { ...node('lost-ring', 'process.stdout.write("H"+"😀".repeat(2000)+"TAIL");' + loop), waitSeconds: 0 })
  await until(async () => (await w.ok('pc_job', { job })).totalBytes === 8005)
  assert.ok(existsSync(join(stateDir, job + '.out.ring')))
  await w.stop()
  const next = await start(options)
  const r = await next.ok('pc_job', { job })
  assert.equal(r.status, 'unknown')
  assert.ok(r.outputTruncated)
  assert.equal(r.output, 'H' + '😀'.repeat(127))
})

for (const [taken, lost] of [[61, false], [64, false], [61, true]] as const) {
  test(`output after room was freed is kept, ${64 - taken} bytes before that${lost ? ', worker lost' : ''}`, async t => {
    const { start, root } = fixture(t)
    const options = { commands: 'all', limits: { ...limits, outputBytes: 64, jobOutputBytes: 64 } } as const
    let w = await start(options)
    const page = async (op: string, total: number) => {
      for (let i = 0; ; i++) {
        const r = await w.ok('pc_job', { op })
        if (r.totalBytes === total) return r
        assert.ok(i < 200, JSON.stringify(r))
        await delay(25)
      }
    }
    await w.ok('pc_exec', { ...node('full', `process.stdout.write("x".repeat(${taken}));` + loop), waitSeconds: 0 })
    await page('full', taken)
    const parts = ['abcdefgh', '12345', 'FINAL\n', '0123456789'.repeat(20)]
    const script = 'const fs=require("fs");let n=0;setInterval(()=>{if(fs.existsSync("go"+n))fs.writeSync(1,' + JSON.stringify(parts) + '[n++])},20)'
    await w.ok('pc_exec', { ...node('late', script), waitSeconds: 0 })
    const kept = 64 - taken, start0 = Math.floor(kept / 2)
    let all = '', output = ''
    for (const [i, part] of parts.entries()) {
      writeFileSync(join(root, 'go' + i), '')
      all += part
      const r = await page('late', all.length)
      const end = Math.max(8 - kept + start0, all.length - (i ? 64 : kept) + start0)
      output = all.slice(0, start0) + all.slice(end)
      assert.deepEqual([r.output, r.droppedRange, r.keptBytes], [output, { start: start0, end }, output.length], 'part ' + i)
      if (!i) await w.ok('pc_job', { op: 'full', cancel: true, waitSeconds: 5 })
    }
    if (!lost) assert.equal((await w.ok('pc_job', { op: 'late', cancel: true, waitSeconds: 5 })).output, output)
    await w.stop()
    w = await start(options)
    assert.equal((await w.ok('pc_job', { op: 'late' })).output, lost ? all.slice(0, start0) : output)
  })
}

test('command file count evicts empty outputs without forgetting the op across restart', async t => {
  const { start, stateDir, root } = fixture(t)
  const options = { commands: 'all', limits: { ...limits, jobOutputs: 2 } } as const
  const w = await start(options)
  const args = node('first', mark)
  const first = await w.ok('pc_exec', args)
  await w.ok('pc_exec', node('second', ''))
  await w.ok('pc_exec', node('third', ''))
  const files = () => readdirSync(stateDir).filter(n => n.endsWith('.out'))
  assert.equal(files().length, 2)
  await w.stop()
  const next = await start({ ...options, limits: { ...options.limits, jobOutputs: 1 } })
  assert.equal(files().length, 1)
  const replay = await next.ok('pc_exec', args)
  assert.equal(replay.outputRemoved, true)
  assert.equal(replay.job, first.job)
  assert.equal(replay.status, 'exited')
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
})

test('a log read error cannot turn an executed job into a retryable failure', async t => {
  const { start, stateDir, root } = fixture(t)
  const w = await start({ commands: 'all' })
  const args = node('ran', mark + '; console.log(42)')
  const first = await w.ok('pc_exec', args)
  writeFileSync(join(stateDir, first.job + '.out'), '')
  for (const reply of [await w.ok('pc_exec', args), await w.ok('pc_job', { op: args.op })]) {
    assert.equal(reply.job, first.job)
    assert.equal(reply.status, 'exited')
    assert.equal(reply.truncated, true)
  }
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
})

for (const stream of ['abcdefghij', 'abcdefghijklmnopqrst', 'abcd😀123456😀XYZ']) {
  test('shortened log never wraps on lookup or replay, even after restart ' + stream, async t => {
    const { start, root, stateDir } = fixture(t)
    const options = { commands: 'all', limits: { ...limits, jobOutputBytes: 10 } } as const
    const args = node('start', mark + ';process.stdout.write("' + stream + '");process.exitCode=5')
    let w = await start(options)
    const first = await w.ok('pc_exec', args)
    assert.ok(first.output.startsWith('abcd'))
    assert.ok(!first.output.includes('�'))
    const file = join(stateDir, first.job + '.out')
    truncateSync(file, stream.includes('😀') ? 9 : 5)
    for (let i = 0; i < 2; i++) {
      if (i) {
        await w.stop()
        w = await start(options)
      }
      for (const page of [await w.ok('pc_job', { op: args.op }), await w.ok('pc_job', { job: first.job, cursor: 5 }),
        await w.ok('pc_exec', args)]) {
        assert.deepEqual([page.job, page.status, page.code], [first.job, 'exited', 5])
        assert.ok(page.outputError)
        assert.equal(page.truncated, true)
        assert.equal(page.output, undefined)
        assert.equal(page.tail, undefined)
      }
    }
    assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
  })
}

test('lost linear stream ends before an incomplete UTF-8 character and warns at the resume cursor', async t => {
  const { start, stateDir } = fixture(t)
  const options = { commands: 'all', limits: { ...limits, jobOutputBytes: 24 } } as const
  const w = await start(options)
  const { job } = await w.ok('pc_exec', { ...node('lost', 'process.stdout.write(Buffer.from("hi😀").subarray(0,-1));' + loop), waitSeconds: 0 })
  const log = join(stateDir, job + '.out')
  await until(async () => (await w.ok('pc_job', { job })).output === 'hi')
  const live = await w.ok('pc_job', { job })
  assert.deepEqual([live.output, live.nextCursor, live.more], ['hi', 2, false])
  await w.stop()
  // A worker lost while it writes leaves a part of a character.
  appendFileSync(log, Buffer.from('😀').subarray(0, -1))
  const next = await start(options)
  for (const cursor of [0, live.nextCursor]) {
    const page = await next.ok('pc_job', { job, cursor })
    assert.deepEqual([page.status, page.output, page.nextCursor, page.more], ['unknown', cursor ? '' : 'hi', 2, false])
    assert.ok(page.outputError)
    assert.equal(page.outputTruncated, true)
  }
})

test('output in pieces keeps its order between both pipes, and a UTF-16LE line its text', async t => {
  const w = await fixture(t).start({ commands: 'all' })
  const pieces = [['stdout', '.'], ['stderr', 'Error\n'], ['stdout', '\n'], ['stdout', '사과', 'utf16le'], ['stdout', '\r\n', 'utf16le']]
  const { output } = await w.ok('pc_exec', { ...node('pieces', JSON.stringify(pieces) +
    '.forEach(([pipe, ...data], i) => setTimeout(() => process[pipe].write(...data), 150 * i))'), waitSeconds: 10 })
  assert.equal(output, '.Error\n\n사과\r\n')
})

test('compact successes retain the nonzero exit code on lookup and replay', async t => {
  const { start, stateDir } = fixture(t)
  const w = await start({ commands: 'all', limits: { ...limits, answerBytes: 128 } })
  const args = node('exit', 'console.log(42);process.exitCode=5')
  const result = await w.ok('pc_exec', args)
  for (const page of [result, await w.ok('pc_job', { op: args.op }), await w.ok('pc_exec', args),
    await w.ok('pc_job', { job: result.job, cancel: true })]) {
    assert.equal(page.code, 5)
    assert.equal(page.truncated, true)
  }
  truncateSync(join(stateDir, result.job + '.out'), 1)
  const damaged = await w.ok('pc_job', { op: args.op })
  assert.equal(damaged.code, 5)
  assert.ok(damaged.outputError)
  assert.equal(damaged.truncated, true)
})

test('compact edits mark omitted details on success and replay', async t => {
  const { start, root } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 128 } })
  const { version: base } = await w.ok('pc_write', create)
  const edit = { op: 'edit', path: create.path, base, edits: [{ old: 'hello', new: 'world' }] }
  const changed = await w.ok('pc_edit', edit)
  assert.equal(changed.truncated, true)
  assert.equal(changed.version.length, 64)
  const replayed = await w.ok('pc_edit', edit)
  assert.deepEqual(replayed, { ...changed, earlierRun: true })
  assert.ok(Buffer.byteLength(JSON.stringify(replayed)) <= 128)
  assert.equal(readFileSync(join(root, create.path), 'utf8'), 'world')
})

for (const capacity of [2, 3, 6]) {
  test('live log damage before another write stays visible across replay at capacity ' + capacity, async t => {
    const { root, stateDir, start } = fixture(t)
    const options = { commands: 'all', limits: { ...limits, jobOutputBytes: capacity } } as const
    const args = node('damage', mark + ';process.stdout.write("abc");const timer=setInterval(()=>{' +
      'if(require("fs").existsSync("go")){clearInterval(timer);process.stdout.write("d");process.exitCode=5}},10)')
    let w = await start(options)
    const { job } = await w.ok('pc_exec', { ...args, waitSeconds: 0 })
    const path = join(stateDir, job + '.out')
    await until(async () => (await w.ok('pc_job', { job })).totalBytes === 3)
    truncateSync(path, capacity === 6 ? 1 : 0)
    if (capacity === 6) assert.ok((await w.ok('pc_job', { job })).outputError)
    writeFileSync(join(root, 'go'), '')
    const end = await w.ok('pc_job', { job, waitSeconds: 3 })
    await w.stop()
    w = await start(options)
    for (const result of [end, await w.ok('pc_job', { job }), await w.ok('pc_exec', args)]) {
      assert.deepEqual([result.job, result.status, result.code, result.totalBytes], [job, 'exited', 5, 4])
      assert.ok(result.outputError, JSON.stringify(result))
      assert.equal(result.outputTruncated, true)
      assert.equal(result.keptBytes, 0)
      assert.equal(result.output, undefined)
      assert.equal(result.tail, undefined)
    }
    assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
  })
}

test('completed shell replay precedes a failing version probe', { skip: !shells.bash }, async t => {
  const { root, start } = fixture(t)
  const options = { commands: 'all', shells } as const
  const args = { op: 'one', shell: 'bash', script: 'printf x >> mark' }
  const first = await start(options)
  const done = await first.ok('pc_exec', args)
  assert.equal(done.code, 0)
  await first.stop()
  const preload = 'import child from "node:child_process";import {syncBuiltinESMExports} from "node:module";' +
    'child.execFile=(file,args,opts,callback)=>callback(Error("probe"));syncBuiltinESMExports()'
  const next = await start(options, false, {
    NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64'),
  })
  assert.deepEqual(await next.ok('pc_exec', args), { ...done, earlierRun: true })
  await next.error('pc_exec', { ...args, script: 'true' }, 'invalid')
  await next.error('pc_exec', { ...args, op: 'two' }, 'unsupported')
  assert.deepEqual(await next.ok('pc_exec', args), { ...done, earlierRun: true })
  assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
})

for (const code of [0, 126]) {
  test('missing start receipt after a real effect preserves uncertainty and output on exit ' + code, async t => {
    const { root, stateDir, start } = fixture(t)
    const w = await start({ commands: 'all' })
    const args = node('receipt', mark + ';const timer=setInterval(()=>{if(require("fs").existsSync("go")){' +
      'clearInterval(timer);console.log("ran");process.exitCode=' + code + '}},10)')
    const pending = w.ok('pc_exec', args)
    await until(() => existsSync(join(root, 'mark')) && readdirSync(stateDir).some(s => s.endsWith('.started')))
    unlinkSync(join(stateDir, readdirSync(stateDir).find(s => s.endsWith('.started'))!))
    writeFileSync(join(root, 'go'), '')
    const result = await pending
    assert.equal(result.status, 'unknown')
    assert.equal(result.code, undefined)
    assert.equal(result.output.trim(), 'ran')
    assert.deepEqual(await w.ok('pc_job', { op: args.op }), result)
    assert.deepEqual(await w.ok('pc_exec', args), { ...result, earlierRun: true })
    assert.equal(readFileSync(join(root, 'mark'), 'utf8'), 'x')
  })
}

test('selected wait covers a pending start and its subsequent execution', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all' })
  const held = Promise.withResolvers<Record<string, any>>()
  w.controls.permit = m => { held.resolve(m); return undefined }
  const command = w.ok('pc_exec', node('pending', 'console.log(1)'))
  const permit = await held.promise
  const query = w.ok('pc_job', { op: 'pending', waitSeconds: 2 })
  assert.equal((await w.ok('pc_job', { op: 'pending' })).status, 'running')
  await delay(100)
  w.send({ ...permit, ok: true })
  assert.deepEqual(await query, await command)
})

test('manual cursor inside a retained scalar is invalid, malformed bytes remain pageable', async t => {
  const { start } = fixture(t)
  const w = await start({ commands: 'all' })
  const { job } = await w.ok('pc_exec', node('emoji', 'process.stdout.write("😀");process.stdout.write(Buffer.of(128,128))'))
  for (const cursor of [1, 2, 3]) await w.error('pc_job', { job, cursor }, 'invalid')
  assert.equal((await w.ok('pc_job', { job, cursor: 5 })).output, '�')
})

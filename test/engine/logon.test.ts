import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { startRouter } from '../../src/router.ts'
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { cli } from '../../src/cli.ts'
import { engineLog } from '../../src/log.ts'
import { mark, markPrefix, running } from '../../src/marks.ts'
import { config, hash, home, openDatabase, routerStatus } from '../../src/state.ts'
import { backgroundCommand } from '../../src/logon.ts'
import { shutdown, supervise } from '../../src/supervisor.ts'
import { until } from './fixture.ts'
import { alive } from './processes.ts'

const root = resolve(import.meta.dirname, '../..')
const entry = join(root, 'src/cli.ts')

function isolated(t: TestContext) {
  const previous = process.env.ILSON_HOME
  const folder = mkdtempSync(join(tmpdir(), "ilson-test-한 & ' "))
  process.env.ILSON_HOME = join(folder, 'private home')
  const dir = home()
  const run = (...args: string[]) => cli(args, Date.now, root, folder)
  const db = openDatabase()
  t.after(async () => {
    try {
      if (running(dir)) await shutdown(db)
    } finally {
      db.close()
      if (previous === undefined) delete process.env.ILSON_HOME
      else process.env.ILSON_HOME = previous
      assert.ok(folder.startsWith(join(tmpdir(), 'ilson-test-')))
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  const file = join(dir, 'engine.jsonl')
  const lines = () => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  return { db, dir, folder, run, file, lines }
}

test('logon Run entry round-trips absolute paths in a private key without a shortcut', async t => {
  const { dir, folder, run } = isolated(t)
  const status = async () => JSON.parse(await run('status', '--json'))
  const before = await status()
  assert.equal(before.router.live, false)
  assert.equal(before.logon.enabled, false)
  const enabled = JSON.parse(await run('logon', 'on', '--json'))
  assert.ok(!existsSync(join(folder, 'ilson.lnk')))
  assert.equal(enabled.source, 'run')
  assert.equal(enabled.registered, true)
  assert.equal(enabled.disabledByWindows, false)
  assert.equal(enabled.conflict, false)
  assert.equal(registry(folder, "$key.GetValue('Ilson Server')"), enabled.command)
  assert.deepEqual(JSON.parse(await run('logon', 'on', '--json')), enabled)
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.command, before.logon.command)
  for (const path of [process.execPath, dir, join(root, 'src/supervisor.ts'), join(root, 'bin/logon.exe')]) {
    assert.ok(enabled.command.includes('"' + path + '"'))
  }
  assert.deepEqual((await status()).logon, enabled)
  assert.deepEqual(JSON.parse(await run('logon', 'status', '--json')), enabled)
  await run('logon', 'off')
  assert.ok(!existsSync(join(folder, 'ilson.lnk')))
  assert.deepEqual((await status()).logon, before.logon)
})

test('supervisor backs off on repeated exits, holds ownership during retries and stops in backoff', async t => {
  const { db, dir, run, lines } = isolated(t)
  const boots: number[] = []
  const loop = supervise(db, () => {
    boots.push(performance.now())
    return spawn(process.execPath, ['-e', 'console.error("untrusted diagnostic");process.exit(7)'],
      { windowsHide: true, stdio: 'ignore' })
  }, true, 80, 250)
  await until(() => lines().length >= 4)
  assert.match((await supervise(db, () => assert.fail('second supervisor launched'), true))!, /still owns/)
  assert.deepEqual(lines().slice(0, 4).map(row => [row.code, row.retryMs]), [[7, 80], [7, 160], [7, 250], [7, 250]])
  await run('shutdown')
  await loop
  assert.equal(running(dir), false)
  assert.ok(boots[1]! - boots[0]! >= 80 && boots[2]! - boots[1]! >= 160)
  assert.doesNotMatch(JSON.stringify(lines()), /untrusted diagnostic/)
})

test('GUI launcher supervises an actual router, duplicate start leaves its boot intact, shutdown persists through retry', async t => {
  const { db, dir, run, lines } = isolated(t)
  await configure(dir)
  // Start in a separate process to verify that the engine survives its parent.
  const start = execFileSync(process.execPath, [entry, 'up'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.match(start, /running/)
  const status = () => routerStatus(db, Date.now())
  const first = status()!
  assert.ok(first.live)
  for (const command of ['start', 'up']) {
    const output = execFileSync(process.execPath, [entry, command], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    assert.match(output, /still owns/)
  }
  assert.equal(status()!.boot, first.boot)
  assert.equal(lines().filter(r => r.event === 'Listening').length, 1)
  process.kill(first.pid)
  await until(() => !alive(first.pid))
  assert.equal(status()!.live, false)
  await until(() => !!status()?.live && status()!.boot !== first.boot, 10000)
  const second = status()!
  assert.ok(lines().some(r => r.retryMs === 1000))
  await run('stop')
  assert.equal(status()!.boot, second.boot)
  await run('shutdown')
  assert.ok(!alive(second.pid))
  await delay(1300)
  assert.equal(status()!.live, false)
  assert.equal(running(dir), false)
  assert.equal(JSON.parse(await run('status', '--json')).stopped, true)
  assert.match(await run('up'), /running/)
  assert.notEqual(status()!.boot, second.boot)
  await run('shutdown')
})

test('startup logs a fixed configuration failure without copying input or raw diagnostics', t => {
  const { dir, lines } = isolated(t)
  writeFileSync(join(dir, 'config.json'), '{"limits":{"logBytes":"untrusted value"}}')
  const result = spawnSync(process.execPath, [entry, 'start', '--local', '--port', '0'],
    { windowsHide: true, timeout: 10000 })
  assert.equal(result.status, 1)
  assert.deepEqual(lines().map(row => row.event), ['Invalid configuration', 'Router exited'])
  assert.doesNotMatch(JSON.stringify(lines()), /logBytes|untrusted/)
})

test('tray recovers a lost outer Windows job once, preserves pause and respects shutdown', async t => {
  const { dir, db, run, lines, folder } = isolated(t)
  await configure(dir)
  const observe = async () => JSON.parse(await run('observe', '--json'))
  assert.deepEqual(await observe(), {})
  const host = spawn(join(root, 'bin/launcher.exe'), ['--', process.execPath, '-e',
    "require('node:child_process').execFileSync(process.execPath,['src/cli.ts','up'],{windowsHide:true});setInterval(()=>{},1000)"],
    { cwd: root, windowsHide: true, stdio: 'ignore' })
  const closed = once(host, 'close')
  let first
  try {
    await until(() => !!routerStatus(db, Date.now())?.live, 15000)
    first = await observe()
    assert.ok(first.run && first.pid > 0)
    assert.equal(JSON.parse(await cli(['observe','--json'], Date.now, folder, folder)).run, undefined)
    await run('stop')
  } finally { host.kill(); await closed }
  await until(() => !running(dir))
  assert.deepEqual(await observe(), {})
  assert.match(await cli(['recover', first.run], Date.now, folder, folder), /skipped/)
  assert.match(await run('recover', 'x'.repeat(43)), /skipped/)
  assert.equal(running(dir), false)
  await Promise.all([run('recover', first.run), run('recover', first.run)])
  const next = await observe()
  assert.ok(next.run && next.run !== first.run)
  assert.equal(lines().filter(line => line.event === 'Listening').length, 2)
  assert.equal(lines().filter(line => line.event === 'Supervisor lost, restarting').length, 1)
  assert.equal(JSON.parse(await run('status','--json')).stopped, true)
  await run('shutdown')
  assert.match(await run('recover', next.run), /skipped/)
  assert.equal(running(dir), false)
})

test('an in-flight tray recovery cannot undo shutdown', async t => {
  const { dir, run, db } = isolated(t)
  await configure(dir)
  const outer = spawn(join(root, 'bin/logon.exe'), ['--', process.execPath, join(root,'src/supervisor.ts'), dir],
    { windowsHide: true, stdio: 'ignore' })
  const closed = once(outer, 'close')
  let observed
  try {
    await until(() => !!routerStatus(db, Date.now())?.live, 15000)
    observed = JSON.parse(await run('observe', '--json'))
  } finally { outer.kill(); await closed }
  await until(() => !running(dir))
  const recovery = run('recover', observed.run)
  await run('shutdown')
  assert.match(await recovery, /cancelled/)
  assert.equal(running(dir), false)
})

test('engine log keeps two bounded backups of complete rows', t => {
  const { dir, file } = isolated(t)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ limits: { logBytes: 4096 } }))
  const limit = config().limits.logBytes
  for (let i = 0; i < 200; i++) engineLog('Router exited', { code: i, retryMs: 1000 })
  const entries = ['.2', '.1', ''].flatMap(suffix => {
    assert.ok(statSync(file + suffix).size <= limit)
    return readFileSync(file + suffix, 'utf8').trim().split('\n').map(line => JSON.parse(line).code)
  })
  assert.equal(entries.at(-1), 199)
  assert.ok(!existsSync(file + '.3'))
  assert.deepEqual(entries, Array.from({ length: entries.length }, (_, i) => 200 - entries.length + i))
})

async function configure(dir: string) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  server.close()
  await once(server, 'close')
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: address.port, publicUrl: 'https://example.com' }))
}

test('shutdown cancels up before its child can own the home', async t => {
  const { dir, run, lines } = isolated(t)
  await configure(dir)
  const pending = run('up')
  await run('shutdown')
  assert.match(await pending, /cancelled/i)
  assert.equal(running(dir), false)
  assert.ok(!lines().some(row => row.event === 'Listening'))
})

test('shutdown during router claim prevents readiness', async t => {
  const { db, dir } = isolated(t)
  const blocker = await mark(markPrefix(dir) + 'worker-stale')
  const start = startRouter({ local: true, port: 0 })
  const stop = shutdown(db)
  blocker.close()
  const router = await start.catch((error: Error) => error)
  if (!(router instanceof Error)) await router.closed
  await stop
  assert.ok(router instanceof Error && /Shutdown/.test(router.message))
})

test('a reused live PID without the matching boot mark cannot block startup', async t => {
  const { db, dir, run } = isolated(t)
  await configure(dir)
  db.prepare('INSERT INTO router VALUES (1,?,?,0,?,0,0,0,0,0)').run('stale', process.pid, Date.now() + 3600000)
  const wrong = await mark(markPrefix(dir) + 'router-other')
  try { assert.equal(routerStatus(db, Date.now())?.live, false) } finally { wrong.close() }
  assert.equal(routerStatus(db, Date.now())?.live, false)
  assert.match(await run('up'), /running/)
  assert.notEqual(routerStatus(db, Date.now())?.boot, 'stale')
})

test('simultaneous up calls share readiness and one listening boot', async t => {
  const { dir, run, lines } = isolated(t)
  await configure(dir)
  const results = await Promise.allSettled([run('up'), run('up')])
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled'])
  // up() observes the live router row before the CLI appends its listening event.
  await until(() => lines().some(r => r.event === 'Listening'))
  assert.equal(lines().filter(r => r.event === 'Listening').length, 1)
})

test('supervisor survives a transient shutdown poll failure and still stops', async t => {
  const { dir, run, lines } = isolated(t)
  await configure(dir)
  const preload = [
    "import { DatabaseSync } from 'node:sqlite'",
    "if (process.argv[1].endsWith('supervisor.ts')) {",
    "  const prepare = DatabaseSync.prototype.prepare",
    "  let failed = false",
    "  DatabaseSync.prototype.prepare = function(sql) {",
    "    if (!failed && sql.includes(\"name='shutdown'\") && prepare.call(this, 'SELECT 1 FROM router').get()) {",
    "      failed = true",
    "      throw Error('synthetic poll error')",
    "    }",
    "    return prepare.call(this, sql)",
    "  }",
    "}",
  ].join('\n')
  const previous = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
  try { await run('up') } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
  }
  await delay(900)
  assert.ok(running(dir))
  assert.ok(lines().some(r => /shutdown poll/i.test(r.event)))
  assert.doesNotMatch(JSON.stringify(lines()), /synthetic poll error/)
  await run('shutdown')
  assert.ok(lines().some(r => r.event === 'Engine shut down'))
})

function registry(folder: string, script: string) {
  assert.ok(folder.startsWith(join(tmpdir(), 'ilson-test-')))
  return execFileSync(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
      '$user=[Microsoft.Win32.Registry]::CurrentUser; $key=$user.CreateSubKey($env:TEST_KEY); ' +
      'try { ' + script + ' } finally { $key.Close() }'],
    { windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_KEY: 'Software\\IlsonStartupTests-' + hash(resolve(folder)) } }).trim()
}

function modifyLink(folder: string, script = '') {
  const { target, args } = backgroundCommand(root)
  execFileSync(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " +
      '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK); ' +
      '$s.TargetPath=$env:TEST_TARGET; $s.WorkingDirectory=$env:TEST_ROOT; $s.Description=$env:TEST_OWNER; ' +
      '$s.Arguments=$env:TEST_ARGS; ' + script + '; $s.Save()'],
    { windowsHide: true, env: { ...process.env, TEST_LINK: join(folder, 'ilson.lnk'), TEST_NODE: process.execPath,
      TEST_ROOT: root, TEST_TARGET: target, TEST_OWNER: 'ilson ' + hash(JSON.stringify([root, home()])),
      TEST_ARGS: args.map(value => '"' + value + '"').join(' ') } })
}

test('legacy shortcut is detected, migrated once or removed directly', async t => {
  const { folder, run } = isolated(t)
  modifyLink(folder)
  const legacy = JSON.parse(await run('logon', 'status', '--json'))
  assert.equal(legacy.source, 'shortcut')
  assert.equal(legacy.enabled, true)
  const migrated = JSON.parse(await run('logon', 'on', '--json'))
  assert.equal(migrated.source, 'run')
  assert.ok(migrated.enabled && !existsSync(join(folder, 'ilson.lnk')))
  await run('logon', 'off')
  modifyLink(folder)
  assert.equal(JSON.parse(await run('logon', 'off', '--json')).registered, false)
  assert.ok(!existsSync(join(folder, 'ilson.lnk')))
})

test('stale Node argument is diagnosed and logon on migrates our shortcut', async t => {
  const { folder, run } = isolated(t)
  modifyLink(folder, "$s.Arguments=$s.Arguments.Replace($env:TEST_NODE, 'missing.exe')")
  const status = JSON.parse(await run('logon', 'status', '--json'))
  assert.equal(status.enabled, false)
  assert.match(status.warning, /Node.*logon on/)
  assert.equal(JSON.parse(await run('logon', 'on', '--json')).enabled, true)
  await run('logon', 'off')
})

test('blocked shortcut removal rolls back only a newly created Run entry', async t => {
  const { folder, run } = isolated(t)
  const link = join(folder, 'ilson.lnk')
  modifyLink(folder)
  const original = readFileSync(link)
  const unlink = fs.unlinkSync
  const fault = t.mock.method(fs, 'unlinkSync', (path: string) => {
    if (path === link) throw new Error('synthetic sharing violation')
    unlink(path)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(run('logon', 'on'), /synthetic sharing violation/)
    assert.equal(JSON.parse(await run('logon', 'status', '--json')).source, 'shortcut')
    assert.deepEqual(readFileSync(link), original)
    unlink(link)
    await run('logon', 'on')
    modifyLink(folder)
    await assert.rejects(run('logon', 'on'), /synthetic sharing violation/)
    assert.equal(JSON.parse(await run('logon', 'status', '--json')).source, 'run')
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
    await run('logon', 'off')
  }
})

test('unrelated shortcut is neither enabled nor overwritten nor deleted', async t => {
  const { folder, run } = isolated(t)
  modifyLink(folder, '$s.TargetPath=$env:TEST_NODE')
  const link = join(folder, 'ilson.lnk')
  const original = readFileSync(link)
  const status = JSON.parse(await run('logon', 'status', '--json'))
  assert.equal(status.enabled, false)
  for (const action of ['on', 'off']) {
    await assert.rejects(run('logon', action), /unrelated/i)
    assert.deepEqual(readFileSync(link), original)
  }
})

test('Windows startup opt-out is reported and never rewritten', async t => {
  const { folder, run } = isolated(t)
  const status = async () => JSON.parse(await run('logon', 'status', '--json'))
  try {
    modifyLink(folder)
    registry(folder, "$key.SetValue('Approval-StartupFolder',[byte[]]@(3),'Binary')")
    assert.equal((await status()).disabledByWindows, true)
    await assert.rejects(run('logon', 'on'), /Windows Settings/)
    assert.ok(existsSync(join(folder, 'ilson.lnk')))
    await run('logon', 'off')
    await run('logon', 'on')
    for (const byte of [2, 3, 6, 7, 99]) {
      registry(folder, "$key.SetValue('Approval-Run',[byte[]]@(" + byte + "),'Binary')")
      const state = await status()
      assert.equal(state.registered, true)
      assert.equal(state.disabledByWindows, byte === 3 || byte === 7)
      assert.equal(state.enabled, byte === 2 || byte === 6)
      if (!state.enabled) assert.match(state.warning, /Windows Settings/)
    }
    await run('logon', 'off')
    assert.equal(registry(folder, "$key.GetValue('Approval-Run')[0]"), '99')
  } finally {
    registry(folder, "$key.Close(); $user.DeleteSubKey($env:TEST_KEY)")
  }
})

test('unrelated Run value blocks changes and preserves the owned shortcut', async t => {
  const { folder, run } = isolated(t)
  try {
    modifyLink(folder)
    registry(folder, "$key.SetValue('Ilson Server','other installation')")
    const state = JSON.parse(await run('logon', 'status', '--json'))
    assert.ok(state.conflict && !state.enabled)
    for (const action of ['on', 'off']) await assert.rejects(run('logon', action), /Unrelated/)
    assert.equal(registry(folder, "$key.GetValue('Ilson Server')"), 'other installation')
    assert.ok(existsSync(join(folder, 'ilson.lnk')))
  } finally { registry(folder, "$key.Close(); $user.DeleteSubKey($env:TEST_KEY)") }
})

for (const partial of [false, true]) {
  test(partial ? 'engine recovers an incomplete append' : 'engine retains blocked rows and reports overflow', t => {
    const { file, lines } = isolated(t)
    engineLog('Test', { n: 0 })
    const append = fs.appendFileSync
    const fault = t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof append>) => {
      if (args[0] !== file) return append(...args)
      if (partial) append(file, (args[1] as Buffer).subarray(0, 11))
      throw Error('blocked')
    })
    syncBuiltinESMExports()
    const count = partial ? 1 : 150
    try {
      for (let n = 1; n <= count; n++) engineLog('Test', { n })
    } finally { fault.mock.restore(); syncBuiltinESMExports() }
    engineLog('Test', { n: count + 1 })
    const rows = lines()
    assert.equal(rows.at(-1).n, count + 1)
    assert.equal(rows[1].n, 1)
    const lost = rows.reduce((n, r) => n + (r.lostRows ?? 0), 0)
    assert.equal(rows.filter(r => r.n !== undefined).length + lost, count + 2)
    if (!partial) {
      assert.ok(lost > 0)
      assert.equal(rows.at(-2).n, count, 'retain the last event even at shutdown during overflow')
    }
  })
}

test('shutdown after GUI spawn waits for a delayed supervisor to exit', async t => {
  const { dir, run, lines } = isolated(t)
  await configure(dir)
  const path = join(dir, 'waiting')
  const preload = [
    "import { writeFileSync } from 'node:fs'",
    "if (process.argv[1].endsWith('supervisor.ts')) {",
    "  writeFileSync(" + JSON.stringify(path) + ", String(process.pid))",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700)",
    "}",
  ].join('\n')
  const previous = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
  const pending = run('up')
  try { await until(() => existsSync(path) && !!readFileSync(path, 'utf8')) } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
  }
  const pid = Number(readFileSync(path, 'utf8'))
  await run('shutdown')
  const stillAlive = alive(pid)
  assert.match(await pending, /cancelled/i)
  await until(() => !alive(pid))
  assert.ok(!stillAlive)
  assert.ok(!lines().some(r => r.event === 'Listening'))
})

test('repair counts an orphaned prefix without overflowing a generation', t => {
  const { file, dir, lines } = isolated(t)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ limits: { logBytes: 4096 } }))
  writeFileSync(file, JSON.stringify({ padding: 'x'.repeat(4060) }) + '\n{"time":')
  engineLog('Recovered')
  assert.ok(statSync(file + '.1').size <= 4096)
  assert.equal(lines()[0].lostRows, 1)
  assert.equal(lines()[1].event, 'Recovered')
})

for (const rotate of [false, true]) {
  test('failed torn row notice survives retry with rotation ' + rotate, t => {
    const { file, dir, lines } = isolated(t)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ limits: { logBytes: 4096 } }))
    const first = JSON.stringify({ event: 'First', padding: 'x'.repeat(rotate ? 4030 : 0) })
    writeFileSync(file, first + '\n{"time":')
    const fault = t.mock.method(fs, 'appendFileSync', () => { throw Error('ENOSPC') })
    syncBuiltinESMExports()
    try { engineLog('Retry') } finally { fault.mock.restore(); syncBuiltinESMExports() }
    engineLog('Third')
    if (rotate) assert.equal(readFileSync(file + '.1', 'utf8'), first + '\n')
    assert.deepEqual(lines().map(row => row.event ?? row.lostRows),
      [...(rotate ? [] : ['First']), 1, 'Retry', 'Third'])
  })
}

test('shutdown carries a pending torn row notice to the fallback', t => {
  const { file, dir } = isolated(t)
  writeFileSync(file, '{"time":')
  const code = [
    'import fs from "node:fs"',
    'import { syncBuiltinESMExports } from "node:module"',
    'import { engineLog } from "./src/log.ts"',
    'const append = fs.appendFileSync',
    'fs.appendFileSync = (path, data) => {',
    '  if (path.endsWith("engine.jsonl")) throw Error("ENOSPC")',
    '  append(path, data)',
    '}',
    'syncBuiltinESMExports()',
    'engineLog("Engine shut down")',
  ].join('\n')
  execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, windowsHide: true, timeout: 5000 })
  const rows = readFileSync(join(dir, 'engine-fallback.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => row.event ?? row.lostRows), [1, 'Engine shut down'])
})

for (const fault of ['busy', 'unopenable']) {
  test('shutdown reaches fallback when the engine lock is ' + fault, t => {
    const { file, dir } = isolated(t)
    const path = file + '.lock'
    const lock = fault === 'busy' ? new DatabaseSync(path) : undefined
    try {
      if (lock) lock.exec('BEGIN EXCLUSIVE')
      else fs.mkdirSync(path)
      execFileSync(process.execPath, ['--input-type=module', '-e',
        'import { engineLog } from "./src/log.ts"; engineLog("Engine shut down")'],
        { cwd: root, windowsHide: true, timeout: 5000 })
      const line = readFileSync(join(dir, 'engine-fallback.jsonl'), 'utf8')
      assert.equal(JSON.parse(line).event, 'Engine shut down')
    } finally { lock?.close() }
  })
}

test('locked engine log retries without another event and retains a final shutdown line', async t => {
  const { file, dir, lines } = isolated(t)
  engineLog('First')
  const command = [
    '$f=[IO.File]::Open($env:TEST_LOG,"Open","ReadWrite","None")',
    'try { [Console]::WriteLine("held"); [Console]::ReadLine() } finally { $f.Close() }',
  ].join('; ')
  const hold = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, env: { ...process.env, TEST_LOG: file } })
  const closed = once(hold, 'close')
  try {
    await once(hold.stdout, 'data')
    engineLog('Second')
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'import { engineLog } from "./src/log.ts"; engineLog("Engine shut down")'],
      { cwd: root, windowsHide: true, timeout: 5000 })
    assert.match(readFileSync(join(dir, 'engine-fallback.jsonl'), 'utf8'), /Engine shut down/)
  } finally { hold.stdin.end('\n'); await closed }
  await until(() => lines().length === 2)
  assert.deepEqual(lines().map(row => row.event), ['First', 'Second'])
})

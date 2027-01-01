import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { routerBindError, StartupError } from './core/owner-error.ts'
import { isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { engineLog } from './log.ts'
import { recordApp } from './app-link.ts'
import { backgroundCommand } from './logon.ts'
import { hasManager, mark, running, supervisorName } from './marks.ts'
import { hash, home, openDatabase, random, routerStatus, shutdownCount, startupReadiness, transaction } from './state.ts'

const duplicate = 'Another router or supervisor still owns this ilson home'
const launcher = resolve(import.meta.dirname, '../bin/launcher.exe')
const entry = join(import.meta.dirname, 'cli.ts')

export async function shutdown(db: DatabaseSync) {
  db.exec("INSERT INTO numbers VALUES ('shutdown',1) ON CONFLICT(name) DO UPDATE SET value=value+1")
  const until = performance.now() + 15000
  while (running(home())) {
    if (performance.now() >= until) throw new Error('Shutdown requested but exit not confirmed')
    await delay(100)
  }
  return 'Engine shut down'
}

// A manager can only recover a background run it saw alive. Bind its observation to
// this installation and shutdown generation. A PID is only used to wait for exit.
function recoveryPrefix(installation: string, generation: number) {
  return 'recovery:' + hash(resolve(installation).toLowerCase()) + ':' + generation + ':'
}

export function observe(db: DatabaseSync, installation: string) {
  const prefix = recoveryPrefix(installation, shutdownCount(db))
  const row = db.prepare('SELECT name,value FROM numbers WHERE name GLOB ?').get(prefix + '*')
  if (!row || !routerStatus(db, Date.now())?.live) return {}
  return { run: String(row.name).slice(prefix.length), pid: Number(row.value) }
}

// Check predictable first-start failures before leaving a detached supervisor retrying.
// This short loopback bind is diagnostic only; the router must still acquire the real listener.
async function checkInitialStart(db: DatabaseSync) {
  const setup = startupReadiness(db)
  switch (setup.state) {
    case 'missing': throw new StartupError('public_url_missing')
    case 'invalid': throw new StartupError('config_invalid')
    case 'locked': throw new StartupError('config_locked')
    case 'mismatch': throw new StartupError('issuer_mismatch')
  }
  // A state.db that nobody may change still answers. The server would end at its first change.
  db.exec('UPDATE numbers SET value=value')
  const listener = createServer(socket => socket.destroy())
  try {
    await new Promise<void>((ready, reject) => {
      listener.once('error', reject)
      listener.listen(setup.port, '127.0.0.1', ready)
    })
  } catch (error) {
    throw routerBindError(error, setup.port)
  } finally {
    if (listener.listening) await new Promise<void>(done => listener.close(() => done()))
  }
}

export async function up(db: DatabaseSync, installation: string, recover?: string) {
  const generation = shutdownCount(db)
  const dir = home()
  if (routerStatus(db, Date.now())?.live) return duplicate
  // Bridge the gap before the GUI child owns its supervisor mark. A second up
  // waits for the same boot. Shutdown counts this mark even before spawn.
  let pending
  try { pending = await mark('starting-' + supervisorName(dir)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
  }
  try {
    const cancelled = () => shutdownCount(db) !== generation
    if (cancelled()) return 'Startup cancelled by shutdown'
    let child: ChildProcess | undefined
    if (pending && !running(dir, false)) {
      if (recover !== undefined) {
        const key = recoveryPrefix(installation, generation) + recover
        if (!db.prepare('SELECT 1 FROM numbers WHERE name=?').get(key)) return 'Recovery skipped'
      }
      // After a lost supervisor the port may still be taken for a moment. The new one retries, as it always did.
      else await checkInitialStart(db)
      if (cancelled()) return 'Startup cancelled by shutdown'
      if (recover !== undefined) engineLog('Supervisor lost, restarting')
      const { target, args, root } = backgroundCommand(installation)
      child = spawn(target, [...args, String(generation)], { cwd: root, stdio: 'ignore', windowsHide: true, detached: true })
      await once(child, 'spawn')
      child.unref()
    }
    const until = performance.now() + 10000
    do {
      if (cancelled()) {
        // Keep the reservation until even a slow GUI launch has acknowledged
        // the old generation by exiting. Never signal a PID from the database.
        if (child && child.exitCode === null && !child.signalCode) {
          const kill = setTimeout(() => child.kill(), 11000)
          child.ref()
          try { await once(child, 'close') } finally { clearTimeout(kill) }
        }
        return 'Startup cancelled by shutdown'
      }
      if (routerStatus(db, Date.now())?.live) return 'Engine running'
      if ((!child || child.exitCode !== null || child.signalCode) && !running(dir, !pending)) {
        throw new Error('Supervisor exited before startup')
      }
      await delay(100)
    } while (performance.now() < until)
    throw new Error('Router not ready. Check engine.jsonl for supervisor retries.')
  } finally { pending?.close() }
}

export async function supervise(db: DatabaseSync, launch: (generation: number) => ChildProcess, restart: boolean,
                                initial = 1000, maximum = 60000, generation = shutdownCount(db)) {
  if (routerStatus(db, Date.now())?.live) return duplicate
  // This named pipe is an ownership mark only. The database carries the shutdown request.
  let owner
  try { owner = await mark(supervisorName(home())) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return duplicate
    throw error
  }
  try {
    // Replace the previous run only after acquiring exclusive ownership. A
    // foreground start invalidates any previous background observation too.
    transaction(db, () => {
      if (shutdownCount(db) !== generation) return
      db.exec("DELETE FROM numbers WHERE name GLOB 'recovery:*'")
      if (restart) db.prepare('INSERT INTO numbers VALUES (?,?)').run(
        recoveryPrefix(resolve(import.meta.dirname, '..'), generation) + random(), process.pid)
    })
    let pause = initial
    let failedAt: number | undefined
    function poll() {
      try {
        const stop = shutdownCount(db) !== generation
        failedAt = undefined
        return stop
      } catch {
        if (failedAt === undefined) {
          engineLog('Supervisor shutdown poll failed, retrying')
          failedAt = performance.now()
        }
        if (performance.now() - failedAt < 10000) return undefined
        engineLog('Shutdown state unavailable, stopping engine')
        return true
      }
    }
    async function stopping() {
      let stop
      while ((stop = poll()) === undefined) await delay(250)
      return stop
    }
    while (!await stopping()) {
      if (routerStatus(db, Date.now())?.live) return duplicate
      const start = performance.now()
      const child = launch(generation)
      // Allow normal HTTP and worker teardown first. Only ever kill our own launcher handle.
      let deadline = 0
      const watch = setInterval(() => {
        if (!deadline && !poll()) return
        deadline ||= failedAt ?? performance.now() + 10000
        if (performance.now() >= deadline) child.kill()
      }, 250)
      const code = await new Promise<number | null>(resolve => {
        child.once('error', () => resolve(null))
        child.once('close', resolve)
      })
      clearInterval(watch)
      if (deadline || await stopping()) break
      if (!restart) {
        engineLog('Router exited', { code })
        if (code === null) throw new Error('Cannot start launcher')
        process.exitCode = code
        return
      }
      if (performance.now() - start >= 60000) pause = initial
      engineLog('Router exited', { code, retryMs: pause })
      const retry = performance.now() + pause
      while (!await stopping() && performance.now() < retry) await delay(Math.min(250, retry - performance.now()))
      pause = Math.min(pause * 2, maximum)
    }
    engineLog('Engine shut down')
  } finally { owner.close() }
}

export async function runEngine(args: string[], restart: boolean, generation?: number) {
  const db = openDatabase()
  try {
    return await supervise(db, generation => spawn(launcher, ['--', process.execPath, entry, 'start', ...args], {
      env: { ...process.env, ILSON_LAUNCHED: '1', ILSON_GENERATION: String(generation) },
      stdio: restart ? 'ignore' : 'inherit', windowsHide: true,
    }), restart, undefined, undefined, generation)
  } finally { db.close() }
}

// While the background server runs, its owner's bookmark opens the web manager. One started by Ilson.exe serves as well.
// It leaves this supervisor's job, because it can shut the server down and start the next one.
function keepManager(dir: string) {
  const manager = join(import.meta.dirname, 'web-manager.ts')
  if (!existsSync(manager) || (process.env.NODE_TEST_CONTEXT && !process.env.ILSON_TEST_MANAGER_PORT)) return
  const { target, root } = backgroundCommand(resolve(import.meta.dirname, '..'))
  let next = 0, pause = 5000
  function check() {
    try {
      if (hasManager(dir)) { pause = 5000; return }
      if (performance.now() < next) return
      next = performance.now() + pause
      pause = Math.min(pause * 2, 300_000)
      spawn(target, ['--apart', '--', process.execPath, manager, '--serve'], { cwd: root, stdio: 'ignore', windowsHide: true, detached: true })
        .once('error', () => {}).unref()
    } catch { /* Looked at again. Ilson.exe opens the manager meanwhile. */ }
  }
  setInterval(check, 3000).unref()
  setTimeout(check, 500).unref()
}

// The startup command supplies the absolute home even without a logon environment variable.
if (import.meta.main) {
  const [dir, generation] = process.argv.slice(2)
  if (!dir || !isAbsolute(dir)) throw new Error('Expected an absolute home')
  process.env.ILSON_HOME = dir
  recordApp()
  process.on('uncaughtExceptionMonitor', () => engineLog('Supervisor failed'))
  keepManager(home())
  try { await runEngine([], true, generation === undefined ? undefined : Number(generation)) } catch {
    engineLog('Supervisor failed')
    process.exitCode = 1
  }
}

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { JobLog, outputPage } from './job-log.ts'
import { CatalogPool, catalogTarget } from './catalog-pool.ts'
import { walk } from './paths.ts'
import { fail, failure, hash, send, size } from './protocol.ts'
import type { Args, Call, Config, Result } from './protocol.ts'
import type { Journal, Row } from './journal.ts'

type Shell = 'powershell' | 'bash'
type Live = { child: ChildProcess, done: Promise<void>, log: JobLog, reason?: 'timed_out' | 'cancelled' }
// pi packages/coding-agent/src/utils/shell.ts and src/core/tools/bash.ts (LICENSE.pi).
// MSYS can cut quoted argv at ~8 KiB or split at LF. Unset before the first user command.
const bashRunner = ': "${ILSON_BASH_COMMAND?missing script}"; eval -- "unset ILSON_BASH_COMMAND; $ILSON_BASH_COMMAND"'
const psFlags = ['-NoLogo', '-NoProfile', '-NonInteractive']
const psSetup = '[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n'

function environment(config: Config, named: boolean): NodeJS.ProcessEnv {
  if (named) return { SystemRoot: process.env.SystemRoot }
  const env: NodeJS.ProcessEnv = {}
  const strip = new Set([...config.stripEnv, ...Object.keys(config.identityEnv)].map(s => s.toUpperCase()))
  for (const [key, value] of Object.entries(process.env)) if (!strip.has(key.toUpperCase())) env[key] = value
  return Object.assign(env, config.identityEnv)
}

function namedOptions(config: Config, extra?: Record<string, string>) {
  const tmp = join(config.stateDir, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const SystemRoot = process.env.SystemRoot!
  const env = { SystemRoot, SystemDrive: process.env.SystemDrive!, PATH: join(SystemRoot, 'System32'),
    TEMP: tmp, TMP: tmp, ...extra, ...config.identityEnv }
  return ['--clear-env', ...Object.entries(env).flatMap(([key, value]) => ['--set', key + '=' + value])]
}

function probe(config: Config, shell: Shell): Promise<string | null> {
  const path = config.shells[shell]
  if (!path || !/^[a-z]:[\\/]/i.test(path) || !existsSync(path)) return Promise.resolve(null)
  const args = shell === 'powershell' ? [...psFlags, '-Command', '$PSVersionTable.PSVersion.ToString()'] : ['--version']
  return new Promise(resolve => {
    execFile(config.launcher, [path, ...args], {
      env: { SystemRoot: process.env.SystemRoot }, timeout: 3000, windowsHide: true, encoding: 'utf8',
    }, (error, output) => resolve(error ? null : output.trim().split(/\r?\n/)[0] || null))
  })
}

export async function waitFor<T>(promise: Promise<T>, call: Call, ms: number) {
  const signal = call.controller.signal
  if (signal.aborted) return
  let timer: NodeJS.Timeout
  let stop: () => void
  const deadline = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined)
    timer = setTimeout(stop, Math.max(0, ms))
    signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timer!)
    signal.removeEventListener('abort', stop!)
  }
}

export class Jobs {
  catalog = new CatalogPool()
  config: Config
  journal: Journal
  versions: Partial<Record<Shell, Promise<string | null>>> = {}
  live = new Map<string, Live>()
  pending = new Map<string, { call: Call, cancelled: boolean, done: Promise<void> }>()
  retained = 0

  constructor(config: Config, journal: Journal) {
    this.config = config
    this.journal = journal
    for (const name of readdirSync(config.stateDir)) {
      if (/^[0-9a-f-]{36}\.started(?:\.failed)?$/.test(name)) unlinkSync(join(config.stateDir, name))
    }
    this.trim()
  }

  async version(shell: Shell, call: Call) {
    // Share even an in-flight or unsuccessful probe. Each caller keeps its own deadline.
    const version = await waitFor(this.versions[shell] ??= probe(this.config, shell), call, call.left())
    call.check()
    if (version === undefined) fail('deadline', 'Call ended')
    if (!version) fail('unsupported', shell + ' is not installed or unavailable')
    return version
  }

  prepare(args: Args<'pc_exec'>) {
    const config = this.config
    if (config.commands === 'none') fail('denied', 'Commands disabled')
    let env: Record<string, string> | undefined
    let program: string, argv: string[], shell: Shell | undefined
    const entry = 'program' in args ? config.programs.find(p => p.name === args.program) : undefined
    // Even under all, an explicitly bound catalog keeps its fixed argv and clean environment.
    const named = config.commands === 'named' || !!entry
    if (named) {
      if (!('program' in args) || args.cwd !== '.') fail('denied', 'Named program at root required')
      if (!entry || !/^[a-z]:[\\/]/i.test(entry.path) || /\.(bat|cmd)$/i.test(entry.path)) fail('denied', 'Program not allowed')
      program = entry.path
      env = entry.env
      argv = [...entry.args, ...args.args]
    } else if ('script' in args) {
      shell = args.shell
      program = config.shells[shell] ?? ''
      argv = shell === 'powershell' ? [...psFlags, '-EncodedCommand',
        Buffer.from(psSetup + args.script, 'utf16le').toString('base64')] : ['--noprofile', '--norc', '-c', args.script]
    } else {
      program = args.program
      argv = args.args
    }
    const seconds = Math.min(args.timeoutSeconds ?? 600, config.limits.maxRunSeconds)
    const fingerprint = hash(JSON.stringify(['pc_exec', config.root, args.cwd.replaceAll('\\', '/'),
      shell, 'program' in args ? args.program : undefined, program, argv, seconds, ...(env ? [env] : [])]))
    // Fingerprint the original argv as before, never the constant transport wrapper.
    if (shell === 'bash' && 'script' in args) {
      if (args.script.length > 32000) fail('invalid', 'script for Git Bash must fit 32000 UTF-16 units')
      argv = ['--noprofile', '--norc', '-c', bashRunner]
    }
    return { program, argv, env, shell, seconds, fingerprint, named }
  }

  async start(args: Args<'pc_exec'>, job: string, plan: ReturnType<Jobs['prepare']>, call: Call) {
    const { config } = this
    const settled = Promise.withResolvers<void>()
    const pending = { call, cancelled: false, done: settled.promise }
    this.pending.set(job, pending)
    try {
      const cwd = walk(config, args.cwd)
      if (!cwd.stat.isDirectory()) fail('refused_path', 'Working folder required')
      call.check()
      const options = plan.named ? namedOptions(config, plan.env) : []
      const catalog = catalogTarget(config, args)
      const target = catalog?.reusable
      const ms = Math.ceil(plan.seconds * 1000)
      const started = join(config.stateDir, job + '.started')
      const argv = [...options, '--started', started, '--timeout-ms', String(ms), '--', plan.program, ...plan.argv]
      const env = environment(config, plan.named)
      if (plan.shell === 'bash' && 'script' in args) {
        for (const key of Object.keys(env)) if (key.toUpperCase() === 'ILSON_BASH_COMMAND') delete env[key]
        env.ILSON_BASH_COMMAND = args.script
      }
      const path = join(config.stateDir, job + '.out')
      const fd = openSync(path, 'wx+')
      let child
      try {
        try {
          await call.permit('start')
        } catch (e) {
          if (!pending.cancelled) throw e
        }
        if (pending.cancelled) {
          this.journal.finish(args.op, { job, status: 'cancelled' })
          return
        }
        if (target) {
          child = await this.catalog.take(target, config.launcher, options, cwd.path, env)
        } else {
          const launcher = spawn(config.launcher, argv, {
            cwd: cwd.path, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
          })
          await once(launcher, 'spawn')
          child = launcher
        }
        call.effect = true
      } finally {
        if (!child) {
          closeSync(fd)
          unlinkSync(path)
        }
      }
      const deadline = performance.now() + ms
      const { promise, resolve } = Promise.withResolvers<void>()
      const log = new JobLog(fd, ms, path)
      const live: Live = { child, done: promise, log }
      this.live.set(job, live)
      if (config.jobEvents) send({ t: 'jobStarted', incarnation: config.incarnation, job, target: catalog?.label })
      const drain = (chunk: Buffer) => {
        const wanted = log.rotating || log.error ? 0 : Math.min(config.limits.jobOutputBytes - log.capacity, chunk.length)
        if (wanted && this.retained + wanted > config.limits.outputBytes) {
          try { this.trim(wanted) } catch { log.error = 'log quota check failed' }
        }
        const growth = log.error ? 0 : Math.min(wanted, Math.max(0, config.limits.outputBytes - this.retained))
        this.retained += growth
        log.append(chunk, growth)
      }
      const timer = setTimeout(() => this.stop(live, 'timed_out'), ms)
      const finish = (code: number | null) => {
        clearTimeout(timer)
        const facts = log.facts()
        closeSync(fd)
        if ((target || code === 124) && performance.now() >= deadline) live.reason ??= 'timed_out'
        const ran = !!target || existsSync(started)
        const failed = !ran && code === 126 && existsSync(started + '.failed')
        try {
          if (ran && !target) unlinkSync(started)
          if (failed) {
            unlinkSync(started + '.failed')
            unlinkSync(path)
          }
        } catch { /* Cleanup must not prevent recording the outcome. */ }
        const result = failed ? { job, status: 'failed_to_start' } : {
          job, status: !ran ? 'unknown' : live.reason ?? (code === null ? 'unknown' : 'exited'),
          ...facts,
          ...(ran && !live.reason && code !== null && { code }) }
        try {
          this.journal.finish(args.op, result)
        } catch {
          return // Journal failure has already initiated fatal shutdown.
        }
        log.finished()
        this.live.delete(job)
        if (config.jobEvents) send({ t: 'jobFinished', incarnation: config.incarnation, job,
          result: result.status === 'exited' ? (code === 0 ? 'ok' : 'failed') : result.status })
        this.trim()
        resolve()
      }
      if (target && child.stdin) {
        this.catalog.run(target, child, job, ms, drain, finish)
      } else {
        for (const pipe of [child.stdout, child.stderr]) {
          pipe.on('data', drain)
          pipe.on('error', () => { log.error = 'pipe read failed' })
        }
        child.once('error', () => { /* close supplies the final status */ })
        child.once('close', finish)
      }
    } finally {
      this.pending.delete(job)
      settled.resolve()
    }
  }

  stop(live: Live, reason: Live['reason']) {
    if (!live.reason && live.child.kill()) live.reason = reason
  }

  trim(incoming = 0) {
    const files = []
    let total = 0
    for (const name of readdirSync(this.config.stateDir)) {
      if (!/^[0-9a-f-]{36}\.out$/.test(name)) continue
      const path = join(this.config.stateDir, name)
      const stat = statSync(path, { throwIfNoEntry: false })
      if (!stat) continue
      total += stat.size
      const job = name.slice(0, -4)
      if (!this.live.has(job) && !this.pending.has(job)) files.push({ path, stat })
    }
    files.sort((a, b) => a.stat.birthtimeMs - b.stat.birthtimeMs)
    let count = files.length
    for (const { path, stat } of files) {
      if (count <= this.config.limits.jobOutputs && total + incoming <= this.config.limits.outputBytes) break
      try {
        unlinkSync(path)
        total -= stat.size
        count--
        if (existsSync(path + '.ring')) unlinkSync(path + '.ring')
      } catch { /* Retry on a later sweep. */ }
    }
    this.retained = total
  }

  status(row: Row): Result {
    const result = this.journal.result(row)
    return { ...result, ...this.live.get(row.job!)?.log.facts(),
      job: row.job!, status: result?.status ??
      (this.live.has(row.job!) || this.pending.has(row.job!) ? 'running' : 'unknown'),
      ...(row.shell && { shell: row.shell, shellVersion: row.shellVersion }) }
  }

  async query(args: Args<'pc_job'>, call: Call) {
    const offset = args.cursor ?? 0
    if (args.scriptOutput) {
      if (args.job || args.op || args.cancel || args.waitSeconds || !Number.isSafeInteger(offset)) {
        fail('invalid', 'Use scriptOutput with cursor only')
      }
      const scriptOutput = args.scriptOutput
      try { return this.output({ scriptOutput }, offset, scriptOutput + '.script') } catch (e) {
        if (!(e instanceof Error)) throw e
        return { scriptOutput, outputError: 'Cannot verify saved output', outputTruncated: true }
      }
    }
    if (this.config.commands === 'none') fail('denied', 'Commands disabled')
    if (!Number.isSafeInteger(offset)) fail('invalid', 'cursor must be a nonnegative safe integer')
    if (args.op && args.job) fail('invalid', 'Specify only one of job and op')
    if (!args.job && !args.op) {
      if (args.cancel) fail('invalid', 'Specify job or op')
      const jobs = []
      let bytes = 50
      for (const row of this.journal.list(offset)) {
        const { ringBytes, ...status } = this.status(row)
        const entry = { ...status, op: row.op }
        bytes += size(entry) + 1
        if (bytes > this.config.limits.answerBytes || jobs.length === 1000) {
          if (!jobs.length) fail('too_large', 'Job entry too large')
          return { jobs, nextCursor: offset + jobs.length }
        }
        jobs.push(entry)
      }
      return { jobs, nextCursor: null }
    }
    const row = args.job ? this.journal.get('job', args.job) : this.journal.get('op', args.op!)
    if (!row?.job) fail('not_found', 'Unknown job')
    if (args.cancel && (this.live.has(row.job) || this.pending.has(row.job))) {
      await call.permit('cancel')
      call.effect = true
    }
    const pending = this.pending.get(row.job)
    const wait = Math.min(args.waitSeconds, this.config.limits.maxWaitSeconds)
    if (args.cancel && pending) {
      pending.cancelled = true
      pending.call.pending?.answer(false)
      await pending.done
    } else if (pending && wait) {
      await waitFor(pending.done, call, call.waitMs(wait))
    }
    const live = this.live.get(row.job)
    if (args.cancel && live) this.stop(live, 'cancelled')
    if (live && wait) await waitFor(live.done, call, call.waitMs(wait))
    const current = this.journal.get('job', row.job)
    if (!current) fail('not_found', 'Unknown job')
    const status = this.status(current)
    const result: Result = { ...status, ...(args.cancel && { cancellation: status.status === 'running' ? 'requested' : 'ended' }) }
    if (status.status === 'failed_to_start') return result
    // A job result is authoritative even if its optional output cannot be read.
    try { return this.output(result, offset) } catch (e) {
      if (!(e instanceof Error) && !call.effect) throw e
      const { ringBytes, ...receipt } = result
      const outputError = e instanceof Error ? 'log read failed' : failure(e).message
      return { ...receipt, truncated: true, outputTruncated: true, outputError }
    }
  }

  output(result: Result, offset: number, name = result.job + '.out') {
    const path = join(this.config.stateDir, name)
    if (!existsSync(path)) {
      const { ringBytes, ...receipt } = result
      return { ...receipt, outputRemoved: true }
    }
    const fd = openSync(path, 'r')
    try {
      return outputPage(fd, result, offset, this.config.limits.answerBytes, path)
    } finally {
      closeSync(fd)
    }
  }
}

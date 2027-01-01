import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { once } from 'node:events'
import { delimiter, dirname, join } from 'node:path'
import { afterBuild, beforeBuild, compareInputs, inputReceipt, sampleBudget, savedState, trackInputs } from './inputs.ts'
import { ConsoleText } from './console-text.ts'
import { JobLog, outputPage } from './job-log.ts'
import { homePath } from '../home.ts'
import { startError } from './start-error.ts'
import { isCatalogProgram } from './catalog-program.ts'
import { CatalogPool, catalogTarget } from './catalog-pool.ts'
import { operationPath, walk } from './paths.ts'
import { fail, failure, hash, maxRunSeconds, send, size } from './protocol.ts'
import type { Args, Call, Config, Result } from './protocol.ts'
import type { Journal, Row, StatusRow } from './journal.ts'

// Keep the only recoverable ID when the first row barely exceeds its page.
// Subsequent rows can move intact to the next page.
function pageBytes(entry: Result, first: boolean, room: number, bytes = size(entry)) {
  if (!first || !entry.interrupted || bytes <= room) return bytes
  delete entry.interrupted
  return size(entry)
}

// Reserve the longer of the numeric cursor and null, including on the final page.
const cursorExtra = (cursor: number) => Math.max(0, String(cursor).length - 4)
const reviewEnvelope = size({ review: [], nextCursor: null })
const jobsEnvelope = size({ jobs: [], nextCursor: null })
// A call is recorded before anything of it runs, but changed permissions start an empty record.
const noCall = 'No call with this op is recorded here. The record starts anew when the permissions change, ' +
  'so check the actual files. If the call changed nothing, send it again'

type Shell = 'powershell' | 'bash'
type Live = { child: ChildProcess, done: Promise<void>, log: JobLog, show?: (writer?: ConsoleText) => void, reason?: 'timed_out' | 'cancelled' }
// pi packages/coding-agent/src/utils/shell.ts and src/core/tools/bash.ts (LICENSE.pi).
// MSYS can cut quoted argv at ~8 KiB or split at LF. Unset before the first user command.
const bashRunner = ': "${ILSON_BASH_COMMAND?missing script}"; eval -- "unset ILSON_BASH_COMMAND; $ILSON_BASH_COMMAND"'
const psFlags = ['-NoLogo', '-NoProfile', '-NonInteractive']
const psSetup = '[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n'
// A script can have to start with `using`, `param` or a named block. Only as its first parameter can the encoding be set
// before all of it runs. The script stays at the top level, where PowerShell takes the exit code from its last statement.
// The parameter has a name no script uses: one may well have its own $OutputEncoding.
const psEncoding = '$IlsonEncoding = ($OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false))'
const psComment = String.raw`<#(?:[^#]|#(?!>))*#>|#[^\n]*(?![^\n])`
const psQuoted = String.raw`'[^']*'|"(?:[^"\x60]|\x60[^])*"`
const psBlank = String.raw`(?:\s|${psComment})*`
// Inside a word # is a letter, as in a path with C#. After a backtick the statement goes on in the next line.
const psUsing = String.raw`${psBlank}using\s(?:(?<=\s)(?:${psComment})|${psQuoted}|\{[^}]*\}|\x60\r?\n|(?!(?<=\s)<?#)[^\n;{'"])*(?:[\n;]|$)`
const psAttribute = (inner: string): string => String.raw`\[(?:${psComment}|${psQuoted}|(?!<?#)[^[\]'"]${inner})*\]`
// Brackets within brackets, as in [OutputType([string[]])].
const psAttributes = [1, 2, 3, 4].reduce(inner => '|' + psAttribute(inner), '').slice(1)
const psStart = new RegExp(String.raw`^(?:${psUsing})*(${psBlank}(?:${psAttributes}${psBlank})*param(?=[\s(])${psBlank}\((?=${psBlank}(\))?))?`, 'i')
const psScript = (script: string) => script.replace(psStart, (start, param, empty) =>
  start + (param ? psEncoding + (empty ? '' : ',') : `${/[^\n;]$/.test(start) ? '\n' : ''}param(${psEncoding});`))
const encoded = (script: string) => ['-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]

function environment(config: Config, named: boolean): NodeJS.ProcessEnv {
  if (named) return { SystemRoot: process.env.SystemRoot }
  const env: NodeJS.ProcessEnv = {}
  const strip = new Set([...config.stripEnv, ...Object.keys(config.identityEnv)].map(s => s.toUpperCase()))
  for (const [key, value] of Object.entries(process.env)) if (!strip.has(key.toUpperCase())) env[key] = value
  // Ilson's own rg comes last, so a program of the owner's with this name goes first.
  const tools = join(dirname(config.launcher), 'tools')
  if (existsSync(tools)) {
    const path = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    env[path] = [env[path], tools].filter(Boolean).join(delimiter)
  }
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
  pending = new Map<string, { call: Call, waiting: boolean, cancelled: boolean, done: Promise<void> }>()
  retained = 0
  private crowded = false

  private queue = new Set<() => void>()
  private full() {
    return this.live.size + [...this.pending.values()].filter(p => !p.waiting).length >= this.config.limits.commands
  }
  // Resolves when a command may have ended. Whoever waited longest looks first.
  private async place(call: Call) {
    const time = this.config.limits.commands ? call.left() - 500 : 0
    const freed = time > 0 && await new Promise<boolean>(resolve => {
      const done = (value: boolean) => {
        clearTimeout(timer)
        this.queue.delete(next)
        call.controller.signal.removeEventListener('abort', next)
        resolve(value)
      }
      const next = () => done(true)
      const timer = setTimeout(() => done(false), time)
      this.queue.add(next)
      call.controller.signal.addEventListener('abort', next, { once: true })
    })
    call.check()
    if (!freed) fail('busy', 'Command limit reached')
  }
  private ended() {
    for (const next of [...this.queue]) next()
  }

  constructor(config: Config, journal: Journal) {
    this.config = config
    this.journal = journal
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

  prepare(args: Args<'pc_exec'>, programs = this.config.programs) {
    return Jobs.plan(this.config, args, programs)
  }

  // A managed reservation and the eventual worker must fingerprint the
  // exact same resolved program, argv, environment, paths and time limit.
  static plan(config: Config, args: Args<'pc_exec'>, programs = config.programs) {
    if (config.commands === 'none') fail('denied', 'Commands disabled')
    let env: Record<string, string> | undefined
    let program: string, argv: string[], shell: Shell | undefined, request: string | undefined
    const entry = 'program' in args ? programs.find(p => p.name === args.program) : undefined
    if (config.policyRoots && 'program' in args && args.program.startsWith('catalog-sync-') && !entry)
      fail('denied', 'Synced tool is not available in this call')
    // Even under all, an explicitly bound catalog keeps its fixed argv and clean environment.
    const named = config.commands === 'named' || !!entry
    if (named) {
      if (!('program' in args) || args.cwd !== '.') fail('denied', 'Named program at root required')
      if (!entry || !/^[a-z]:[\\/]/i.test(entry.path) || /\.(bat|cmd)$/i.test(entry.path)) fail('denied', 'Program not allowed')
      program = entry.path
      // The named launcher clears the owner environment. Forward the resolved
      // profile only to our fixed catalog bridge, never to arbitrary programs.
      const catalog = isCatalogProgram(entry)
      env = catalog ? { ...entry.env, ILSON_HOME: homePath() } : entry.env
      argv = [...entry.args, ...args.args]
      if (catalog && args.args.length === 1) request = args.args[0]
    } else if ('script' in args) {
      shell = args.shell
      program = config.shells[shell] ?? ''
      argv = shell === 'powershell' ? [...psFlags, ...encoded(psSetup + args.script)] : ['--noprofile', '--norc', '-c', args.script]
    } else {
      // cmd.exe looks for its options in the whole command line: started as C:/…/cmd.exe it reads "/cmd.exe" as /c md.
      program = /^[a-z]:\//i.test(args.program) ? args.program.replaceAll('/', '\\') : args.program
      argv = args.args
    }
    const seconds = Math.min(args.timeoutSeconds ?? 600, maxRunSeconds)
    // A relative folder keeps its historical key. An absolute one, possible only with policy roots,
    // is keyed by its validated root spelling, so it is refused here before any reservation.
    const cwd = config.policyRoots && /^[A-Za-z]:[\\/]/.test(args.cwd) ? operationPath(config, args.cwd) : args.cwd.replaceAll('\\', '/')
    const fingerprint = hash(JSON.stringify(['pc_exec', config.root, cwd,
      shell, 'program' in args ? args.program : undefined, program, argv, seconds, ...(env ? [env] : []),
      ...(args.track ? [{ track: args.track }] : []), ...(args.produces ? [{ produces: args.produces }] : [])]))
    // Fingerprint the original argv as before, never the transport wrapper.
    if (shell === 'bash' && 'script' in args) {
      if (args.script.length > 32000) fail('invalid', 'script for Git Bash must fit 32000 UTF-16 units')
      argv = ['--noprofile', '--norc', '-c', bashRunner]
    }
    // The bridge reads its request from stdin. A command line would cut a long input off at 32,767 characters.
    if (request !== undefined) argv = argv.slice(0, -1)
    // PowerShell 7 otherwise writes redirected errors as CLIXML under -EncodedCommand. 5.1 ignores it.
    if (shell === 'powershell' && 'script' in args) argv = [...psFlags, '-OutputFormat', 'Text', ...encoded(psScript(args.script))]
    return { program, argv, env, shell, seconds, fingerprint, named, request }
  }

  async start(args: Args<'pc_exec'>, job: string, plan: ReturnType<Jobs['prepare']>, call: Call) {
    const { config } = this
    const settled = Promise.withResolvers<void>()
    const pending = { call, waiting: true, cancelled: false, done: settled.promise }
    const cancelled = () => this.journal.finish(args.op, { job, status: 'cancelled', note: 'Cancelled before it started. Nothing ran.' })
    this.pending.set(job, pending)
    try {
      // A command waits for a place while its call has time. It is recorded by now, so that it can be found and cancelled.
      while (!pending.cancelled && this.full()) await this.place(call)
      if (pending.cancelled) return cancelled()
      pending.waiting = false
      const cwd = walk(config, args.cwd)
      if (!cwd.stat.isDirectory()) fail('refused_path', 'Working folder required')
      if (cwd.path.length > 258) fail('invalid', 'Windows starts no program in a folder whose full path has more than 258 characters. Use a folder above it')
      call.check()
      if (args.produces && !args.track) fail('invalid', 'Specify track for build inputs')
      let inputs
      try { inputs = args.track && trackInputs(config, args.track, call, this.journal, args.cwd) }
      catch (e) {
        // A dedicated verifier must close a reservation even when
        // the sampling cap prevents launch. Keep ordinary pc_exec
        // failures unchanged. Never start a command with untracked inputs.
        const code = failure(e).code
        if (code !== 'too_large' || !this.journal.db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verifier_identity'").get()) throw e
        this.journal.finish(args.op, { job, status: 'failed_to_start', unsupportedInput: code })
        return
      }
      const outputs = args.produces && beforeBuild(config, args.produces, call, args.cwd)
      // Start and non-exited outcomes report the same paths, never pre-build stamps.
      const unknownOutputs = outputs?.map(({ path }) => ({ path, state: 'unknown' as const }))
      const options = plan.named ? namedOptions(config, plan.env) : []
      const catalog = catalogTarget(call.programs ? {...config,programs:call.programs} : config, args)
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
        if (pending.cancelled) return cancelled()
        if (inputs) this.journal.recordStart(args.op, inputs.map(f => ({ ...f, state: 'unknown' })), unknownOutputs)
        if (target) {
          child = await this.catalog.take(target, config.launcher, options, cwd.path, env)
        } else {
          const how = { cwd: cwd.path, windowsHide: true, env }
          const launcher = plan.request === undefined
            ? spawn(config.launcher, argv, { ...how, stdio: ['ignore', 'pipe', 'pipe'] }) : spawn(config.launcher, argv, how)
          // The pipes of a program that did not start fail as well. Nobody else listens to them yet.
          for (const pipe of [launcher.stdout, launcher.stderr]) pipe?.on('error', () => {})
          await once(launcher, 'spawn')
          // A bridge that ends early closes this pipe. Its exit tells the outcome.
          launcher.stdin?.on('error', () => {})
          launcher.stdin?.end(plan.request)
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
        if (!chunk.length) return
        const wanted = log.error ? 0 : Math.min(config.limits.jobOutputBytes - log.capacity, chunk.length)
        if (wanted && !this.crowded && this.retained + wanted > config.limits.outputBytes) {
          try { this.trim(wanted) } catch { log.error = 'log quota check failed' }
        }
        const growth = log.error ? 0 : Math.min(wanted, Math.max(0, config.limits.outputBytes - this.retained))
        this.retained += growth
        log.append(chunk, growth)
      }
      const timer = setTimeout(() => this.stop(live, 'timed_out'), ms)
      const finish = (code: number | null, why?: string) => {
        clearTimeout(timer)
        const facts = log.facts()
        closeSync(fd)
        if ((target || code === 124) && performance.now() >= deadline) live.reason ??= 'timed_out'
        const ran = !!target || existsSync(started)
        try {
          if (ran && !target) unlinkSync(started)
          if (why) {
            unlinkSync(started + '.failed')
            unlinkSync(path)
          }
        } catch { /* Cleanup must not prevent recording the outcome. */ }
        const result = why ? { job, status: 'failed_to_start', note: why } : {
          job, status: !ran ? 'unknown' : live.reason ?? (code === null ? 'unknown' : 'exited'),
          ...facts,
          ...(ran && !live.reason && code !== null && { code }),
          // Who calls a skill or an MCP tool cannot set the time.
          ...(ran && live.reason === 'timed_out' && plan.request === undefined && { note: plan.seconds < maxRunSeconds
            ? 'Stopped at its time limit. To give it more time, use a new op and a longer timeoutSeconds, up to ' + maxRunSeconds + '.'
            : 'Stopped at the longest time limit there is. Split the work into shorter commands.' }) }
        try {
          const tracked = inputs && result.status === 'exited' ? compareInputs(config, inputs) : undefined
          const produced = outputs && tracked ? afterBuild(config, outputs) : unknownOutputs
          this.journal.finish(args.op, result, tracked, produced)
        } catch {
          return // Journal failure has already initiated fatal shutdown.
        }
        log.finished()
        this.live.delete(job)
        this.ended()
        if (config.jobEvents) send({ t: 'jobFinished', incarnation: config.incarnation, job,
          result: result.status === 'exited' ? (code === 0 ? 'ok' : 'failed') : result.status })
        this.trim()
        resolve()
      }
      if (target && child.stdin) {
        this.catalog.run(target, child, job, ms, drain, finish)
      } else {
        const texts = [child.stdout, child.stderr].map(pipe => {
          const text = new ConsoleText()
          pipe.on('data', (chunk: Buffer) => {
            live.show!(text) // The other pipe's text came first.
            drain(text.push(chunk))
          })
          pipe.on('error', () => { log.error = 'pipe read failed' })
          return text
        })
        live.show = writer => { for (const text of texts) if (text !== writer) drain(text.show()) }
        child.once('error', () => { /* close supplies the final status */ })
        child.once('close', async code => {
          for (const text of texts) drain(text.end())
          // Only the launcher leaves this mark. A program that ran can end with 126 as well.
          const failed = code === 126 && !existsSync(started) && existsSync(started + '.failed')
          finish(code, failed ? await startError(args, plan, cwd.path, env) : undefined)
        })
      }
    } finally {
      this.pending.delete(job)
      settled.resolve()
      this.ended()
    }
  }

  stop(live: Live, reason: Live['reason']) {
    if (!live.reason && live.child.kill()) live.reason = reason
  }

  trim(incoming = 0) {
    const names = new Set(readdirSync(this.config.stateDir))
    const files = []
    let total = 0
    for (const name of names) {
      const [, job, kind] = /^([0-9a-f-]{36})\.(out|out\.ring|started|started\.failed)$/.exec(name) ?? []
      if (!job) continue
      const path = join(this.config.stateDir, name)
      const ended = !this.live.has(job) && !this.pending.has(job)
      if (kind !== 'out') {
        // A start mark, or a ring whose output is gone. Another program may have held it when it should have gone.
        if (ended && !(kind === 'out.ring' && names.has(job + '.out'))) try { unlinkSync(path) } catch { /* Retry on a later sweep. */ }
        continue
      }
      const stat = statSync(path, { throwIfNoEntry: false })
      if (!stat) continue
      total += stat.size
      if (ended) files.push({ path, stat })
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
    // Only running commands are left. Do not look again for each of their chunks, but once one has ended.
    this.crowded = total + incoming > this.config.limits.outputBytes
  }

  // A recorded unknown (e.g. an unconfirmed launch) is different from a
  // reservation whose owner disappeared without recording any outcome.
  commandState(row: StatusRow, result: Result | undefined) {
    if (result) return { status: result.status }
    if (row.incarnation !== this.journal.incarnation) return { status: 'unknown', interrupted: true }
    return { status: this.live.has(row.job!) || this.pending.has(row.job!) ? 'running' : 'unknown' }
  }

  status(row: StatusRow): Result {
    const result = this.journal.result(row)
    const live = this.live.get(row.job!)
    // result() parses a fresh object. Most finished commands already have
    // the exact status, with no live facts or shell fields to overlay.
    if (!live && !row.shell && result?.status !== undefined && result.job === row.job) return result
    return { ...result, ...live?.log.facts(),
      job: row.job!, ...this.commandState(row, result),
      ...(row.shell && { shell: row.shell, shellVersion: row.shellVersion }) }
  }

  private attachEvidence(entry: Result, row: Row, page?: { remaining: ReturnType<typeof sampleBudget>, overhead: number }) {
    if (!row.tracked) return
    const inputs = inputReceipt(this.config, JSON.parse(row.tracked), page?.remaining, this.journal)
    const outputs = row.produced ? inputReceipt(this.config, JSON.parse(row.produced), page?.remaining) : undefined
    // Preserve the single-row review threshold (it reserved a null output)
    // separately from the bytes actually appended to the page.
    const overhead = page ? page.overhead + (outputs ? 0 : ',"outputs":null'.length) : 128 // log page
    const bytes = size({ ...entry, inputs, outputs })
    const compact = bytes + overhead > this.config.limits.answerBytes
    entry.inputs = compact ? { state: inputs.state, buildWarning: inputs.buildWarning } : inputs
    if (outputs) entry.outputs = compact ? { state: outputs.state } : outputs
    if (!compact) return bytes
  }

  // Do not infer overall success from a matching subset. Each command keeps
  // its own exit status, inputs and outputs. Edits show saved byte equality.
  review(cursor: number | undefined, call: Call, op?: string, job?: string) {
    const { config, journal } = this
    const commands = config.commands !== 'none'
    if (!config.write && !commands) fail('denied', 'Review requires edit or command access')
    const rows = journal.review(cursor, config.write, commands, op, job)
    if ((op || job) && !rows.length) fail('not_found', op ? noCall : 'Unknown job')
    const remaining = sampleBudget()
    if (commands) remaining.producers = new Map()
    const review: Result[] = []
    const limit = config.limits.answerBytes
    let used = 0 // prior entries and one separating comma per prior entry
    let last: number | null = null
    for (const row of rows) {
      call.check()
      if (review.length === 8 || remaining.bytes === 0) return { review, nextCursor: last }
      const outcome = journal.result(row)
      const overhead = reviewEnvelope + cursorExtra(row.id)
      const room = limit - overhead - used
      const entry: Result = { op: row.op }
      let bytes: number | undefined
      if (row.file_path) {
        const version = outcome?.version
        entry.path = row.file_path
        Object.assign(entry, journal.editState(row.incarnation, version))
        // No need to read an edit's file if even the shortest state cannot fit.
        bytes = size({ ...entry, current: 'match' })
        if (bytes <= room) {
          const current = savedState(config, row.file_path, version, remaining)
          entry.current = current
          bytes += current.length - 'match'.length
        }
      } else {
        entry.job = row.job
        Object.assign(entry, this.commandState(row, outcome))
        if (outcome?.code !== undefined) entry.code = outcome.code
        bytes = this.attachEvidence(entry, row, { remaining, overhead })
      }
      const length = pageBytes(entry, !review.length, room, bytes)
      if (length > room) {
        if (!review.length) fail('too_large', 'Query job or edits:true', { job: row.job ?? undefined, nextCursor: row.id })
        return { review, nextCursor: last }
      }
      used += length + 1
      review.push(entry)
      last = row.id
    }
    return { review, nextCursor: null }
  }

  // facts: what the answer about one job says besides, counted when its output is cut to size.
  async query(args: Args<'pc_job'>, call: Call, facts: Result = {}) {
    const offset = args.cursor ?? 0
    const validCursor = Number.isSafeInteger(offset)
    const pageOnly = validCursor && !args.job && !args.cancel && !args.waitSeconds
    if (args.review) {
      if (!validCursor || args.cancel || args.waitSeconds || args.edits || args.scriptOutput ||
          [args.op, args.job, args.cursor].filter(v => v !== undefined).length > 1)
        fail('invalid', 'Give review:true alone or with one of op, job and cursor')
      return this.review(args.cursor, call, args.op, args.job)
    }
    if (args.edits) {
      if (!this.config.write) fail('denied', 'Write access required for edit history')
      if (!pageOnly || args.scriptOutput || (args.op && args.cursor !== undefined))
        fail('invalid', 'Use edits with cursor or op only')
      return this.journal.edits(this.config.limits.answerBytes, args.cursor, args.op)
    }
    if (args.scriptOutput) {
      if (!pageOnly || args.op) fail('invalid', 'Use scriptOutput with cursor only')
      const scriptOutput = args.scriptOutput
      try { return this.output({ scriptOutput }, offset, scriptOutput + '.script') } catch (e) {
        if (!(e instanceof Error)) throw e
        return { scriptOutput, outputError: 'Cannot verify saved output', outputTruncated: true }
      }
    }
    if (this.config.commands === 'none') fail('denied', 'Commands disabled')
    if (!validCursor) fail('invalid', 'cursor must be a nonnegative safe integer')
    if (args.op && args.job) fail('invalid', 'Specify only one of job and op')
    if (!args.job && !args.op) {
      if (args.cancel) fail('invalid', 'Specify job or op')
      const jobs = []
      let bytes = jobsEnvelope, last: number | null = null
      for (const row of this.journal.list(args.cursor)) {
        let entry = this.status(row)
        if ('ringBytes' in entry || 'note' in entry) {
          // Avoid deleting a property in the middle of a truncated log's facts.
          const { ringBytes, note, ...publicStatus } = entry
          entry = publicStatus
        }
        entry.op = row.op
        // Reserve space for the row cursor or null. A small page
        // must not lose the only operation ID to an optional detail.
        const room = this.config.limits.answerBytes - bytes - cursorExtra(row.id) - Number(jobs.length > 0)
        const entryBytes = pageBytes(entry, !jobs.length, room)
        if (entryBytes > room || jobs.length === 1000) {
          if (!jobs.length) fail('too_large', 'Job entry too large', { job: row.job, nextCursor: row.id })
          return { jobs, nextCursor: last }
        }
        bytes += entryBytes + Number(jobs.length > 0)
        jobs.push(entry)
        last = row.id
      }
      return { jobs, nextCursor: null }
    }
    const row = args.job ? this.journal.get('job', args.job) : this.journal.get('op', args.op!)
    if (args.op && !row) fail('not_found', noCall)
    if (!row?.job) fail('not_found', 'Unknown job')
    // This worker owns the journal. Only a permit or wait can yield to a
    // pending launch, cancellation, release or completion before status().
    const refresh = (args.cancel || args.waitSeconds > 0) && (this.live.has(row.job) || this.pending.has(row.job))
    if (args.cancel && refresh) {
      await call.permit('cancel')
      call.effect = true
    }
    const pending = this.pending.get(row.job)
    const wait = Math.min(args.waitSeconds, this.config.limits.maxWaitSeconds)
    if (args.cancel && pending) {
      pending.cancelled = true
      pending.call.pending?.answer(false)
      this.ended()
      await pending.done
    } else if (pending && wait) {
      await waitFor(pending.done, call, call.waitMs(wait))
    }
    const live = this.live.get(row.job)
    if (args.cancel && live) this.stop(live, 'cancelled')
    if (live && wait) await waitFor(live.done, call, call.waitMs(wait))
    this.live.get(row.job)?.show?.()
    const current = refresh ? this.journal.get('job', row.job) : row
    if (!current) fail('not_found', 'The call ended before its command started. Nothing ran')
    const result: Result = { ...this.status(current), ...facts }
    this.attachEvidence(result, current)
    if (args.cancel) result.cancellation = result.status === 'running' ? 'requested' : 'ended'
    if (this.pending.get(row.job)?.waiting) result.note = 'Waiting for another command to end. Nothing has run yet.'
    // Nothing has run, so there is no log.
    if (result.status === 'failed_to_start' || result.note && result.status !== 'timed_out') return result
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

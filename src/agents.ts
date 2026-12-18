import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import type { DatabaseSync } from 'node:sqlite'
import { getSync } from './sync-store.ts'
import { policyJournal } from './policy-store.ts'
import { decideOperation } from './policy-gate.ts'
import { attachGuidance } from './guidance-management.ts'
import { recordCollector } from './connection-cleanup.ts'
import { permission, journalFolder } from './grants.ts'
import { editionKey } from './grant-life.ts'
import { acknowledge, grantStopTable, openStops, stopReason } from './grant-stop.ts'
import type { Grant } from './grants.ts'
import { appendRow, appendRows, engineLog } from './log.ts'
import { stopCount, sweep } from './state.ts'
import { taskMonitor, taskRef, type TaskResult } from './task-monitor.ts'
import type { config } from './state.ts'
import { audit, callCeilingSeconds, failure, fitFailure, redact, schemas, size, waitMarginSeconds } from './worker/protocol.ts'
import type { Config, Failure, Outcome, Receipt } from './worker/protocol.ts'
import { compactReadReceipts, scriptOptions, type PublicReceipt } from './worker/script-options.ts'

const launcher = resolve(import.meta.dirname, '../bin/launcher.exe')
const entry = join(import.meta.dirname, 'worker/main.ts')
export type Tool = keyof typeof schemas
type Answer = Outcome & { calls?: PublicReceipt[], output?: string, scriptOutput?: string, truncated?: boolean, outputRemoved?: boolean }
export type Request = {
  connection: string, agent: string, tool: Tool, args: Record<string, unknown>,
  arrival: number, signal: AbortSignal, caller?: string, scope?: string
}
type Completion = { value: Answer, effect: boolean, call?: Call }
type Call = Request & {
  id: string, deadline: number, timer: NodeJS.Timeout, watchdog: NodeJS.Timeout,
  finish: (answer: Answer, effect: boolean) => void, sent: boolean, extra: boolean
  permit: boolean
  sync?: ReturnType<typeof getSync>
  ownerCancelled?: boolean
  committing?: Outcome & { effect: boolean }
  createdFolders?: string[]
  guidanceFiles?: string[]
  script?: { compact: boolean, calls: Receipt[], effect: boolean, pending: Map<number, { fields: object, started: number, permit: boolean }> }
}
type Worker = {
  grant: Grant, incarnation: string, child: ChildProcessWithoutNullStreams,
  state: 'starting' | 'ready' | 'ending' | 'dead', calls: Map<string, Call>,
  jobName: string, ending?: Promise<boolean>, startup: NodeJS.Timeout, closed: Promise<void>, reason?: string
}
type Message = { incarnation?: string, index?: number } & (
  { t: 'jobStarted', job: string, target?: string } | { t: 'jobFinished', job: string, result: TaskResult } |
  { t: 'ready', journalCreated: boolean } | { t: 'fatal', error: string } | { t: 'done', id: string } |
  ({ t: 'result', id: string, effect: boolean, staged?: boolean, guidanceFiles?:string[] } & Outcome) |
  { t: 'stored', id: string, error?: Failure } | { t: 'permit', seq: number, id: string } |
  { t: 'inner', index: number, id: string, seq: number, tool: string, op?: string, fields: object } |
  { t: 'innerDone', index: number, id: string, code: string, effect: boolean, job?: string, command?: Receipt['command'] } |
  { t: 'policy', seq:number, id:string, tool:string, args:Record<string,unknown> } |
  { t: 'lock', seq: number, id: string, op: string, dev: string, ino: string, createdFolders?: string[] }
)

const denied = { ok: false, error: { code: 'denied', message: 'Access unavailable. This call changed nothing.' } } as const
const withheld = { ok: false, error: { code: 'withheld', message: 'Access unavailable. This call may have made its change.' } } as const
const busy = { ok: false, error: { code: 'busy', message: 'No available slot or worker starting or ending' } } as const
const lost = { ok: false, error: { code: 'worker_lost', message: 'Worker ended. Outcome unknown.' } } as const
const late = { ok: false, error: { code: 'deadline', message: 'Deadline reached. A change may have run. Repeat the same op with the same arguments.' } } as const

function end(worker: Worker, reason = 'worker failure') {
  if (worker.state === 'dead' || worker.ending) return
  worker.state = 'ending'
  worker.reason ??= reason
  worker.ending = new Promise(resolve => {
    const helper = spawn(launcher, ['--end-job', worker.jobName, '--wait-ms', '5000'],
      { windowsHide: true, stdio: 'ignore', timeout: 6500 })
    helper.on('error', () => { /* close follows */ })
    helper.once('close', code => {
      const { child } = worker
      if (child.exitCode !== null || child.signalCode !== null) return resolve(code === 0)
      const timer = setTimeout(() => { child.kill(); resolve(false) }, 2000)
      child.once('exit', () => { clearTimeout(timer); resolve(code === 0) })
    })
  })
}

function send(worker: Worker, message: object) {
  worker.child.stdin.write(JSON.stringify(message) + '\n')
}

export function agents(db: DatabaseSync, dir: string, settings: ReturnType<typeof config>,
                       prefix: string, boot: string, now: () => number) {
  const { limits, shells, stripEnv } = settings
  const workers = new Map<string, Worker>()
  const deliveredGuidance = new Set<string>()
  const monitor = taskMonitor(db, boot, now)
  // Each Call object belongs to exactly one worker incarnation.
  const locks = new Map<string, Call>()
  const waiting = new Map<Call, Worker>()
  const running = new Set<Call>()
  const started = now()
  const previous = db.prepare('SELECT * FROM router').get()
  let completed = stopCount(db), seen = completed, closing = false
  let ended = previous?.completed === completed ? Number(previous.ended) : 0
  let confirmed = previous?.completed === completed ? !!previous.confirmed : !previous?.workers
  let stopping: { ended: number, confirmed: boolean } | undefined
  // Per-participant stop accounting, by connection/agent key, for this router run only.
  // `unknownAt` holds the wall time of the last call or task whose outcome is not known.
  // `unconfirmed` holds keys whose worker ended without a confirmed empty job.
  const unknownAt = new Map<string, number>()
  const unconfirmed = new Set<string>()
  grantStopTable(db)

  // Only blocked agents need a queue. Keep a separate count after the last
  // accepted row so a loss notice can never overtake rows waiting for rotation.
  type LogRow = { line: Buffer, count: number }
  type Backlog = { connection: string, agent: string, rows: LogRow[], bytes: number, lost: number, scheduled?: boolean }
  const backlogs = new Map<string, Backlog>()
  const cleanup = recordCollector(db,dir,id=>{
    for (const worker of workers.values()) if (worker.grant.connection===id) return false
    for (const [path,queue] of backlogs) if (queue.connection===id) backlogs.delete(path)
    return true
  })

  function enqueue(queue: Backlog, line: Buffer, count: number) {
    if (queue.rows.length >= 128 || queue.bytes + line.length > 256 * 1024) return false
    queue.rows.push({ line, count })
    queue.bytes += line.length
    return true
  }

  function notice(queue: Backlog) {
    if (!queue.lost) return
    const row = { time: new Date(now()), connection: queue.connection, agent: redact(queue.agent), lostRows: queue.lost }
    const line = Buffer.from(JSON.stringify(row) + '\n')
    if (enqueue(queue, line, queue.lost)) queue.lost = 0
  }

  function flush(stateDir: string, queue: Backlog) {
    if (backlogs.get(stateDir)!==queue) return
    if (queue.scheduled && !closing) return
    try {
      if (!queue.rows.length) notice(queue)
      if (queue.rows.length) queue.bytes -= appendRows(join(stateDir, 'log.jsonl'), queue.rows, limits.logBytes)
      // Seal any gap behind the older rows before accepting new entries.
      notice(queue)
      if (!queue.rows.length) backlogs.delete(stateDir)
      else if (!closing) {
        queue.scheduled = true
        setImmediate(() => {
          queue.scheduled = false
          if (!closing) flush(stateDir, queue)
        })
      }
      return true
    } catch { return false } // Retry on the next row or heartbeat.
  }

  function log(stateDir: string, connection: string, agent: string, entry: object) {
    const line = Buffer.from(JSON.stringify({ time: new Date(now()), connection, agent: redact(agent), ...entry }) + '\n')
    const blocked = backlogs.get(stateDir)
    if (blocked) flush(stateDir, blocked)
    let queue = backlogs.get(stateDir)
    if (!queue) {
      if (line.length <= limits.logBytes) {
        try { return appendRow(join(stateDir, 'log.jsonl'), line, limits.logBytes) } catch { /* Retain the complete row. */ }
      }
      queue = { connection, agent, rows: [], bytes: 0, lost: 0 }
      backlogs.set(stateDir, queue)
    }
    if (queue.lost || line.length > limits.logBytes || !enqueue(queue, line, 1)) queue.lost++
  }

  function report() {
    db.prepare('INSERT OR REPLACE INTO router (id,boot,pid,started,heartbeat,seen,completed,workers,ended,confirmed) ' +
      'VALUES (1,?,?,?,?,?,?,?,?,?)').run(boot, process.pid, started, now(), seen, completed, workers.size, ended, +confirmed)
  }

  function current(expected: Grant) {
    const { connection, agent } = expected
    const grant = permission(db, connection, agent, now(), completed)
    return JSON.stringify(grant) === JSON.stringify(expected)
  }

  // Ends the worker of each stopped grant and acknowledges for this run. Drained only
  // when no worker of that grant remains and every job it ran was confirmed ended.
  function settleStops() {
    for (const row of openStops(db)) {
      const key = row.connection + '/' + row.agent
      const worker = workers.get(key)
      if (worker) end(worker, stopReason)
      const drained = !worker && !unconfirmed.has(key)
      const uncertain = (row.boot !== null && row.boot !== boot) || unconfirmed.has(key) ||
        (unknownAt.get(key) ?? -Infinity) >= row.since
      acknowledge(db, row, boot, drained, uncertain)
    }
  }

  function tick() {
    for (const [stateDir, queue] of backlogs) flush(stateDir, queue)
    try {
      sweep(db, now())
      // A failure here must not end other participants' workers. Retried on the next tick.
      try { settleStops() } catch { engineLog('Grant stop acknowledgement failed, retrying on the next tick') }
      seen = stopCount(db)
      if (seen !== completed) stopping ??= { ended: 0, confirmed: true }
      for (const worker of workers.values()) {
        if (stopping) end(worker, 'owner stop')
        else if (worker.state === 'ending' || !current(worker.grant)) end(worker, 'permission changed')
      }
      if (stopping && !workers.size) {
        completed = seen
        ended = stopping.ended
        confirmed = stopping.confirmed
        stopping = undefined
      }
      report()
      monitor.sync()
      cleanup.collect()
    } catch {
      engineLog('Router state unavailable, ending workers')
      for (const worker of workers.values()) end(worker, 'state unavailable')
    }
  }
  report()
  monitor.sync()
  cleanup.collect()
  const timer = setInterval(tick, 1000)

  function release(call: Call) {
    for (const [key, owner] of locks) if (owner === call) locks.delete(key)
  }

  function admitScripts() {
    for (const [call, worker] of waiting) {
      if (running.size >= limits.scriptsOnPC) break
      waiting.delete(call)
      if (Date.now() >= call.deadline) {
        call.finish(busy, false)
        continue
      }
      running.add(call)
      if (worker.state === 'ready') dispatch(worker, call)
    }
  }

  function dispatch(worker: Worker, call: Call) {
    const { id, tool, args, deadline, signal } = call
    if (waiting.has(call)) return
    if (signal.aborted || Date.now() >= deadline) return call.finish(late, false)
    try {
      if (!current(worker.grant)) return call.finish(denied, possibleEffect(call))
      if (call.script && worker.grant.policyEpoch) call.sync = getSync(db,call.connection)
    } catch { return call.finish(denied, possibleEffect(call)) }
    call.sent = true
    send(worker, { t: 'call', id, tool, args, deadline, sync:call.sync, scope: call.script ? call.scope : undefined })
    if (call.script) monitor.start(worker, 'pc_code', id, () => {
      if (worker.state !== 'ready' || call.committing || !worker.calls.has(id)) return
      call.ownerCancelled = true
      send(worker, { t: 'cancel', id })
    })
  }

  function finishInner(call: Call, index: number, code: string, job?: string, command?: Receipt['command']) {
    const script = call.script!
    const { fields, started } = script.pending.get(index)!
    const receipt = script.calls[index]!
    receipt.code = code
    if (command) receipt.command = command
    receipt.durationMs = Math.max(0, Date.now() - started)
    log(join(dir, 'agents', call.connection, call.agent), call.connection, call.agent,
      { caller: call.caller, fromScript: true, tool: receipt.tool, ...fields, code, durationMs: receipt.durationMs,
        ref: job ? taskRef(job) : undefined })
    script.pending.delete(index)
  }

  // A permit may already have been acted on when the worker disappears.
  function possibleEffect(call: Call) {
    if (!call.script) return call.permit
    return !!call.committing || call.script.effect || [...call.script.pending.values()].some(p => p.permit)
  }

  // One release decision, including validation, capacity, interruption and worker loss.
  // Unscoped selector errors cannot name a grant or dispatch work.
  function checked(grant: Grant | undefined, { value, effect, call }: Completion, selectorError?: Failure): Answer {
    if (selectorError) return { ok: false, error: selectorError }
    try {
      if (!grant || !current(grant)) return effect ? withheld : denied
    } catch { return effect ? withheld : denied }
    if (!value.ok && value.error.code === 'denied' && effect) return withheld
    if (!call) return value
    const script = call.script
    if (!script) {
      if (Date.now() >= call.deadline && (value.ok || value.error.code !== 'deadline')) value = late
      if (!value.ok && value.error.code === 'deadline' && !value.error.createdFolders && call.createdFolders) {
        return { ok: false, error: { ...value.error, createdFolders: call.createdFolders } }
      }
      return value
    }
    if (Date.now() >= call.deadline && (value.ok || value.error.code !== 'busy')) value = late
    const snapshot = script.calls.map((entry, index) => {
      const pending = script.pending.get(index)
      return pending ? { ...entry, durationMs: Math.max(0, Date.now() - pending.started) } : { ...entry }
    })
    const calls = script.compact ? compactReadReceipts(snapshot) : snapshot
    if (value.ok) {
      const result = fitReceipts({ calls, ...value.result })
      if (result) return { ok: true, result, ...(value.images && { images: value.images }) }
      value = { ok: false, error: { code: 'too_large', message: 'Return value too large' } }
    }
    return { ok: false, calls, error: value.error }
  }

  // Keep every operation ID and make omissions visible. Spend the remaining
  // bytes on failures and unfinished work before confirmed zero exits.
  function fitReceipts<T extends object>(body: T & { calls?: PublicReceipt[] }) {
    if (size(body) <= limits.answerBytes) return body
    if (!body.calls?.some(c => c.command)) return
    const calls: PublicReceipt[] = body.calls.map(({ command, ...base }) => base)
    const compact = { ...body, calls, commandsOmitted: true }
    let room = limits.answerBytes - size(compact)
    if (room < 0) return
    for (const success of [false, true]) {
      for (const [index, { command }] of body.calls.entries()) {
        if (!command || (command.status === 'exited' && command.exitCode === 0) !== success) continue
        const cost = size({ command }) - 1
        if (cost > room) continue
        calls[index]!.command = command
        room -= cost
      }
    }
    return compact
  }

  // Measure exactly the JSON sent as MCP text, including the snapshot and any escaping.
  function scriptFailure(error: Failure, calls: PublicReceipt[] = []) {
    const { code, line = null } = error
    const access = code === 'denied' || code === 'withheld'
    const short = code === 'denied' ? 'No change.' : code === 'withheld' ? 'A change may have run.' : 'Failed'
    for (const message of [error.message, short]) {
      const body = access ? { error: { code, message } } : { ...error.partial, calls, error: { code, message, line } }
      const fitted = fitReceipts(body)
      if (fitted) return fitted
    }
    // Configuration covers an empty list. The worker reserves space before each admission.
    throw new Error('Script failure exceeded the reserved answer size')
  }

  function receive(worker: Worker, m: Message) {
    if (worker.state === 'ending' || worker.state === 'dead') return
    if (m.incarnation !== undefined && m.incarnation !== worker.incarnation) return
    if (m.t === 'fatal') {
      if (m.error === 'Cannot open or read journal') {
        const { connection, agent } = worker.grant
        if (worker.grant.policyEpoch) policyJournal(db,connection,worker.grant.policyEpoch,-1)
        else db.prepare('UPDATE grants SET journal=-1 WHERE connection=? AND agent=? AND COALESCE((SELECT value FROM numbers WHERE name=?),0)=?')
          .run(connection, agent, editionKey(connection,agent),worker.grant.edition)
        for (const call of worker.calls.values()) call.finish(denied, possibleEffect(call))
      }
      return end(worker)
    }
    if (m.t === 'ready') {
      if (worker.state !== 'starting' || m.incarnation !== worker.incarnation) return
      if (m.journalCreated !== !worker.grant.journalExpected) return end(worker)
      if (m.journalCreated) {
        const { connection, agent } = worker.grant
        const result = worker.grant.policyEpoch ? policyJournal(db,connection,worker.grant.policyEpoch,1) :
          db.prepare('UPDATE grants SET journal=1 WHERE connection=? AND agent=? AND journal=0 AND NOT ended ' +
          'AND COALESCE((SELECT value FROM numbers WHERE name=?),0)=?')
          .run(connection, agent,editionKey(connection,agent),worker.grant.edition)
        if (!result.changes) return end(worker)
        worker.grant.journalExpected = true
      }
      clearTimeout(worker.startup)
      worker.state = 'ready'
      for (const call of worker.calls.values()) dispatch(worker, call)
      return
    }
    if (m.t === 'jobStarted' || m.t === 'jobFinished') {
      if (m.incarnation !== worker.incarnation || worker.state !== 'ready') return
      const { job } = m
      if (m.t === 'jobFinished') return monitor.finish(worker, 'pc_exec', job, m.result)
      return monitor.start(worker, 'pc_exec', job, () => {
        if (worker.state === 'ready') send(worker, { t: 'stopJob', incarnation: worker.incarnation, job })
      }, m.target)
    }
    if (!('id' in m)) return
    const call = worker.calls.get(m.id)
    if (!call?.sent) return
    if (m.t === 'stored') {
      const result = call.committing
      if (!result) return end(worker)
      // A confirmed store commit is an effect even without a file or command receipt.
      return call.finish(m.error ? { ok: false, error: m.error } : result, result.effect || !m.error)
    }
    if (m.t === 'result') {
      if (m.guidanceFiles) {
        call.guidanceFiles = m.guidanceFiles
        delete m.guidanceFiles
      }
      // Keep the slot until durable acknowledgement. Recheck access on release.
      if (m.ok && m.staged && call.script) {
        if (call.signal.aborted) return call.finish(late, m.effect)
        const approved = checked(worker.grant, { value: m, effect: m.effect, call })
        if (!approved.ok) return call.finish(approved, m.effect)
        call.committing = m
        return send(worker, { t: 'commitStore', id: call.id })
      }
      return call.finish(m, m.effect)
    }
    if (m.t === 'innerDone') {
      // A leaf can hit its deadline before its admission request reaches the pipe.
      if (!call.script?.pending.has(m.index)) {
        if (m.code !== 'deadline') end(worker)
        return
      }
      call.script.effect ||= m.effect
      return finishInner(call, m.index, m.code, m.job, m.command)
    }
    if (m.t === 'done') return call.finish(late, possibleEffect(call))
    const { id, seq, t } = m
    if (t === 'lock' && m.op === 'release') return release(call)
    let ok = !call.signal.aborted && current(worker.grant) && Date.now() < call.deadline
    // A sync edit must not interrupt unrelated file operations. Do recheck a
    // cached tool selection before admitting a command and just before launch.
    if (ok && call.sync && (t==='permit' || ((t==='inner' || t==='policy') && m.tool==='pc_exec')))
      ok = JSON.stringify(call.sync) === JSON.stringify(getSync(db,call.connection))
    if (t==='policy') {
      const {connection,agent,policyEpoch}=worker.grant
      const result=ok && policyEpoch ? decideOperation(db,connection,agent,policyEpoch,m.tool,m.args,call.scope??'',now()) : 'denied'
      return send(worker,{t,id,seq,index:m.index,ok:result==='approved',approvalPending:result==='pending'})
    }
    if (t === 'inner') {
      if (!call.script || m.index !== call.script.calls.length) return end(worker)
      call.script.calls.push({ tool: m.tool, ...(m.op !== undefined && { op: m.op }), code: 'deadline', durationMs: 0 })
      call.script.pending.set(m.index, { fields: m.fields, started: Date.now(), permit: false })
    }
    if (t === 'permit' && ok) {
      if (!call.script) call.permit = true
      else {
        const leaf = call.script.pending.get(m.index!)
        if (!leaf) return end(worker)
        leaf.permit = true
      }
    }
    if (t === 'lock') {
      // A direct deadline can win before the worker's final permit timer.
      if (!call.script && m.createdFolders?.length) call.createdFolders = m.createdFolders
      const key = m.dev + ':' + m.ino
      ok &&= m.op === 'acquire' && !locks.has(key)
      if (ok) locks.set(key, call)
    }
    send(worker, { t, id, seq, index: m.index, ok })
  }

  function start(key: string, grant: Grant, stateDir: string) {
    const incarnation = randomUUID()
    const journal = grant.policyEpoch ? join(stateDir,'policy-'+grant.policyEpoch) : journalFolder(stateDir,grant.edition)
    const hello: Config = { t: 'hello', ...grant, jobEvents: true, stateDir:journal, incarnation, launcher, shells, stripEnv, limits,
      mark: prefix + 'worker-' + incarnation, identityEnv: { ILSON_AGENT: key } }
    const jobName = prefix + incarnation
    const child = spawn(launcher, ['--job-name', jobName, '--', process.execPath, entry], { windowsHide: true })
    const closed = Promise.withResolvers<void>()
    const worker: Worker = { grant, incarnation, jobName, child, state: 'starting', calls: new Map(),
      startup: setTimeout(() => end(worker, 'startup timeout'), 10000), closed: closed.promise }
    workers.set(key, worker)
    child.on('error', () => { worker.state = 'ending' })
    child.stdin.on('error', () => end(worker))
    child.stdout.on('error', () => end(worker))
    child.stderr.resume()
    child.once('close', async () => {
      clearTimeout(worker.startup)
      worker.state = 'ending'
      const empty = worker.ending && await worker.ending
      if (!empty) unconfirmed.add(key)
      if (stopping) {
        stopping.ended++
        stopping.confirmed &&= !!empty
      }
      worker.state = 'dead'
      if (monitor.lost(worker)) unknownAt.set(key, Date.now())
      workers.delete(key)
      for (const call of worker.calls.values()) {
        const effect = possibleEffect(call)
        if (call.script) for (const index of call.script.pending.keys()) finishInner(call, index, 'worker_lost')
        call.finish(lost, effect)
      }
      log(stateDir, grant.connection, grant.agent, { event: 'worker ended', reason: worker.reason ?? 'process exit' })
      if (!closing) {
        try { settleStops() } catch { engineLog('Grant stop acknowledgement failed, retrying on the next tick') }
      }
      closed.resolve()
      if (!closing && stopping !== undefined && !workers.size) tick()
    })
    createInterface({ input: child.stdout }).on('line', line => {
      try { receive(worker, JSON.parse(line)) } catch { end(worker) }
    })
    send(worker, hello)
    return worker
  }

  function admit(request: Request, stateDir: string, grant: Grant): Answer | Promise<Completion> {
    const { connection, agent, arrival, signal } = request
    if (!Object.hasOwn(schemas, request.tool)) {
      return { ok: false, error: { code: 'invalid', message: 'name must be a listed tool' } }
    }
    const parsed = schemas[request.tool].safeParse(request.args)
    if (!parsed.success) return { ok: false, error: failure(parsed.error) }
    request = { ...request, args: parsed.data }
    const key = connection + '/' + agent
    const existing = workers.get(key)
    if (existing && existing.state !== 'ready') return busy
    if (existing && JSON.stringify(grant) !== JSON.stringify(existing.grant)) {
      end(existing, 'permission changed')
      return denied
    }
    if (!existing && workers.size >= limits.workersOnPC) return busy
    let total = 0, local = 0, own = 0, reserved = false
    let extraLocal = 0, extraTotal = 0
    for (const worker of workers.values()) {
      for (const call of worker.calls.values()) {
        if (worker === existing && request.tool === 'pc_code' && call.script) return busy
        if (call.extra) {
          if (worker === existing) reserved = true
          if (call.connection === connection) extraLocal++
          extraTotal++
        }
        total++
        if (call.connection === connection) local++
        if (worker === existing) own++
      }
    }
    const extra = own >= limits.callsPerAgent || local >= limits.callsPerConnection || total >= limits.callsOnPC
    if (extra && (reserved || extraLocal >= 2 || extraTotal >= 4 || !existing || grant.commands === 'none' || request.tool !== 'pc_job' ||
        request.args.cancel !== true || !!request.args.job === !!request.args.op ||
        local >= limits.callsPerConnection + 2 || total >= limits.callsOnPC + 4)) return busy
    let duration = limits.callSeconds * 1000
    // Only starts and selected jobs can wait. A list or output page keeps the normal budget.
    const args = parsed.data
    if ('waitSeconds' in args && ('cwd' in args || (!args.scriptOutput && !!args.job !== !!args.op))) {
      const wait = Math.min(args.waitSeconds, limits.maxWaitSeconds)
      if (wait > 0) duration = Math.min(callCeilingSeconds, Math.max(limits.callSeconds, wait + waitMarginSeconds)) * 1000
    }
    let compact = false
    if (request.tool === 'pc_code') {
      try {
        const { options, compactReads, script } = scriptOptions(request.args.script as string)
        request.args.script = script
        compact = compactReads
        duration = Math.min(options.timeoutMs ?? limits.scriptSeconds * 1000, limits.maxScriptSeconds * 1000)
      } catch (e) {
        return { ok: false, error: { code: 'invalid', message: (e as Error).message.slice(0, 256) } }
      }
    }
    const deadline = arrival + duration
    if (deadline <= Date.now()) return late
    const worker = existing ?? start(key, grant, stateDir)
    const id = randomUUID()
    const answer = Promise.withResolvers<Completion>()
    const cancel = () => {
      if (call.sent) send(worker, { t: 'cancel', id })
      else call.finish(late, possibleEffect(call))
    }
    const left = Math.max(0, deadline - Date.now())
    const call: Call = { ...request, id, sent: false, permit: false, extra, deadline,
      script: request.tool === 'pc_code' ? { compact, calls: [], effect: false, pending: new Map() } : undefined,
      timer: setTimeout(() => {
        if (waiting.has(call)) call.finish(busy, false)
        else if (!call.sent) call.finish(late, possibleEffect(call))
        else answer.resolve({ value: late, effect: possibleEffect(call), call })
      }, left),
      watchdog: setTimeout(() => end(worker, 'watchdog'), left + 2000),
      finish(value, effect) {
        // A started operation that may have changed something but returned no outcome.
        if (effect && !value.ok && ['worker_lost', 'deadline', 'denied', 'withheld'].includes(value.error.code)) {
          unknownAt.set(key, Date.now())
        }
        if (call.script && call.sent) monitor.finish(worker, 'pc_code', id, value.ok ? 'ok' :
          value === late && (call.ownerCancelled || signal.aborted) ? 'cancelled' :
          value.error.code === 'deadline' ? 'timed_out' : 'failed')
        signal.removeEventListener('abort', cancel)
        clearTimeout(call.timer)
        clearTimeout(call.watchdog)
        release(call)
        worker.calls.delete(id)
        waiting.delete(call)
        answer.resolve({ value, effect, call })
        if (running.delete(call)) queueMicrotask(admitScripts)
      },
    }
    worker.calls.set(id, call)
    signal.addEventListener('abort', cancel, { once: true })
    if (call.script) {
      waiting.set(call, worker)
      admitScripts()
    } else if (worker.state === 'ready') dispatch(worker, call)
    return answer.promise
  }

  async function call(request: Request, selectorError?: Failure) {
    const { connection, agent, tool, args, arrival, caller } = request
    const stateDir = join(dir, 'agents', connection, agent)
    let grant: Grant | undefined
    let completion: Completion = { value: denied, effect: false }
    try {
      if (!selectorError && !closing && !request.signal.aborted) grant = permission(db, connection, agent, now(), completed)
      if (grant) {
        const result = admit(request, stateDir, grant)
        completion = result instanceof Promise ? await result : { value: result, effect: false }
      }
    } catch { grant = undefined }
    let answer = checked(grant, completion, selectorError)
    if (answer.ok && grant?.policyEpoch && completion.call?.guidanceFiles) {
      try {
        const result = attachGuidance(db,connection,grant.policyEpoch,completion.call.guidanceFiles,
          answer.result,limits.answerBytes,now(),request.scope,deliveredGuidance)
        if (result !== answer.result) answer = current(grant) ? {...answer,result} : completion.effect ? withheld : denied
      } catch { /* Optional project guidance must not replace a tool's outcome. */ }
    }
    if (!answer.ok) {
      answer = tool === 'pc_code' ? { ok: false, ...scriptFailure(answer.error, answer.calls) }
        : { ok: false, error: fitFailure(answer.error, limits.answerBytes) }
    }
    if (selectorError) return answer
    try {
      // Unknown names must not let callers create arbitrary state directories.
      if (!answer.ok && answer.error.code === 'denied' &&
          !db.prepare('SELECT 1 FROM grants WHERE connection=? AND agent=?').get(connection, agent)) return answer
      const id = tool === 'pc_code' && completion.call?.sent ? completion.call.id :
        answer.ok && (tool === 'pc_exec' || tool === 'pc_job') ? answer.result.job : undefined
      const cancelled = request.signal.aborted || (completion.call?.ownerCancelled && completion.value === late)
      log(stateDir, connection, agent, { caller, tool: Object.hasOwn(schemas, tool) ? tool : 'unknown', ...audit(args),
        ref: typeof id === 'string' ? taskRef(id) : undefined,
        code: cancelled ? 'cancelled' : answer.ok ? 'ok' : answer.error.code,
        durationMs: Date.now() - arrival })
    } catch { engineLog('Could not write agent log') }
    return answer
  }

  async function close() {
    closing = true
    clearInterval(timer)
    for (const worker of workers.values()) end(worker, 'router shutdown')
    await Promise.all(Array.from(workers.values(), w => w.closed))
    monitor.sync()
    await cleanup.idle()
    cleanup.collect()
    await cleanup.idle()
    for (const [stateDir, queue] of backlogs) {
      while (flush(stateDir, queue) && backlogs.has(stateDir)) await yieldTurn()
      if (backlogs.has(stateDir)) engineLog('Agent log unavailable at shutdown', {
        unwritten: queue.rows.reduce((n, row) => n + row.count, queue.lost)
      })
    }
    db.prepare('UPDATE router SET heartbeat=0, workers=0 WHERE boot=?').run(boot)
  }
  return { call, close, workers }
}

export type Agents = ReturnType<typeof agents>

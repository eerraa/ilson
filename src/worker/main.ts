import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { mark } from '../marks.ts'
import { code } from './code.ts'
import { checkEdit, publish, read } from './files.ts'
import { staleJobs } from './inputs.ts'
import { Jobs, waitFor } from './jobs.ts'
import { Journal } from './journal.ts'
import { operationPath, verify } from './paths.ts'
import { answerCap, Call, fail, failure, fitFailure, hash, hello, schemas, send, shutdown, size, stopping } from './protocol.ts'
import type { Args, Config, Outcome, Result } from './protocol.ts'
import { search } from './search-pool.ts'
import { view } from './view.ts'
import { discoverGuidance, guidanceCount } from './guidance.ts'

let config: Config, journal: Journal, jobs: Jobs
// Finished scripts whose saved values wait for the router's word.
const staged = new Map<string | number, Call>()
const calls = new Map<string | number, Call>()
const active = new Map<string, { fingerprint: string, promise: Promise<Result>, job?: string }>()

async function change(args: Args<'pc_write' | 'pc_edit' | 'pc_exec'>, call: Call) {
  const { op } = args
  if (!('cwd' in args) && !config.write) fail('denied', 'Write disabled')
  if ('edits' in args && args.check) {
    if (active.has(op) || journal.get('op', op)) fail('invalid', 'Use a fresh op for a new edit check')
    return checkEdit(config, args, call)
  }
  const plan = 'cwd' in args ? jobs.prepare(args,call.programs) : undefined
  // Omitted/false share the original serialized shape so historical retries still replay.
  const effect = 'edits' in args ? { ...args, exact: args.exact || undefined, check: undefined } : args
  const fingerprint = 'cwd' in args ? plan!.fingerprint : hash(JSON.stringify({
    tool: 'edits' in args ? 'pc_edit' : 'pc_write', root: config.root, ...effect, path: operationPath(config,args.path),
  }))
  let row = active.get(op) ?? journal.get('op', op)
  let shellVersion: string | undefined
  if (!row && plan?.shell) {
    shellVersion = await jobs.version(plan.shell, call)
    // Another caller may have reserved or completed the op during the probe.
    row = active.get(op) ?? journal.get('op', op)
  }
  // A command waits for a place while its call has time. The same op may have started meanwhile.
  while (!row && plan && jobs.full()) {
    await jobs.place(call)
    row = active.get(op) ?? journal.get('op', op)
  }
  let job = row?.job ?? undefined
  let result: Result | undefined
  if (row) {
    if (row.fingerprint !== fingerprint) fail('invalid', 'op already names a different effect. Reuse its original arguments or choose a new op')
    if ('promise' in row) {
      result = await waitFor(row.promise, call, call.left())
      if (!result) fail('deadline', 'Operation pending', { job })
    } else {
      result = journal.result(row)
      if (!result && row.incarnation !== config.incarnation) {
        call.effect = true
        fail('unknown_outcome', 'Previous worker did not record the outcome', { job })
      }
    }
  } else {
    if (plan) job = randomUUID()
    let reserved = false
    const reserve = () => {
      call.check()
      journal.reserve(op, fingerprint, job, plan?.shell, shellVersion, 'path' in args ? args.path : undefined)
      reserved = true
    }
    const promise = (async () => {
      if ('cwd' in args) {
        reserve()
        await jobs.start(args, job!, plan!, call)
        return { job }
      }
      const result = await publish(config, args, call, reserve)
      journal.finish(op, result)
      return result
    })()
    // Identical calls join even while the first folder lock is still pending.
    active.set(op, { fingerprint, promise, job })
    try {
      result = await promise
    } catch (e) {
      if (reserved && !stopping) journal.release(op)
      throw e
    } finally { active.delete(op) }
  }
  call.effect = true
  if (result && !job) return result
  if (!job || !('cwd' in args)) fail('unknown_outcome', 'Missing outcome')
  try {
    return await jobs.query({ job, waitSeconds: args.waitSeconds, cancel: false }, call)
  } catch (e) {
    throw { ...failure(e), job }
  }
}

async function run(call: Call, tool: string, args: unknown): Promise<Result> {
  call.check()
  // A server may have been disabled while a long script was awaiting a result.
  // Recheck its digest (or the skill bundle) before asking for approval or launching.
  if (call.sync && tool==='pc_exec' && args && typeof args==='object' && 'program' in args &&
      typeof args.program==='string' && args.program.startsWith('catalog-sync-')) {
    const program=args.program
    const { syncedPrograms } = await import('./sync-catalog.ts')
    if (!call.programs?.some(p=>p.name===program) ||
        !(await syncedPrograms(config.stateDir,call.sync)).some(p=>p.name===program))
      fail('denied','The PC settings changed. Refresh the tool list.')
    call.check()
  }
  // An unrestricted policy needs no approval round-trip. Publication and launch still recheck the grant.
  if (config.policyRoots && !config.policyAutomatic && tool!=='pc_code') {
    if (!Object.hasOwn(schemas,tool)) fail('unsupported','Unknown tool')
    args=schemas[tool as keyof typeof schemas].parse(args)
    await call.ask('policy',{tool,args})
  }
  switch (tool) {
    case 'pc_code': return code(config, call, schemas.pc_code.parse(args).script, invoke, journal)
    case 'pc_read': return read(config, schemas.pc_read.parse(args), call)
    case 'pc_view': return view(config, schemas.pc_view.parse(args), call)
    case 'pc_glob': return search(config, schemas.pc_glob.parse(args), call)
    case 'pc_grep': return search(config, schemas.pc_grep.parse(args), call)
    case 'pc_write': return change(schemas.pc_write.parse(args), call)
    case 'pc_edit': return change(schemas.pc_edit.parse(args), call)
    case 'pc_exec': return change(schemas.pc_exec.parse(args), call)
    case 'pc_job': return jobs.query(schemas.pc_job.parse(args), call)
    default: fail('unsupported', 'Unknown tool')
  }
}

async function invoke(call: Call, tool: string, args: unknown): Promise<Outcome> {
  try {
    let result = await run(call, tool, args)
    if (call.createdFolders.length) result = { ...result, createdFolders: call.createdFolders }
    if (call.answerBytes !== undefined) {
      // A capped read is sized by its tool. Never shorten it here and lose its cursor.
      // The pending size is a private hint that its caller removes before publication.
      const { pendingBytes: _, ...shown } = result
      if (size(shown) > answerCap(config, call)) fail('too_large', 'Answer too large')
      return { ok: true, result }
    }
    if (size(result) > config.limits.answerBytes) {
      if (result.version && (tool === 'pc_edit' || tool === 'pc_write')) {
        const summary = { version: result.version, replacements: result.replacements, firstChangedLine: result.firstChangedLine, truncated: true }
        result = size(summary) <= config.limits.answerBytes ? summary : { version: result.version, truncated: true }
      } else if (result.job) {
        const compact: Result = { job: result.job, status: result.status, cancellation: result.cancellation, truncated: true }
        for (const key of ['code', 'inputs', 'outputs', 'outputError', 'outputTruncated', 'interrupted']) {
          if (result[key] !== undefined && size({ ...compact, [key]: result[key] }) <= config.limits.answerBytes) {
            compact[key] = result[key]
          }
        }
        result = compact
      } else fail('too_large', 'Answer too large')
      // Config validation covers every compact outcome produced by this worker.
      if (size(result) > config.limits.answerBytes) fail('unknown_outcome', 'Unexpected stored outcome size')
    }
    if ((tool === 'pc_edit' || tool === 'pc_write') && typeof result.version === 'string' &&
        (tool === 'pc_write' ? !result.truncated : 'diff' in result) && config.commands !== 'none' &&
        args && typeof args === 'object' && typeof (args as { path?: unknown }).path === 'string') {
      const stale = staleJobs(config, (args as { path: string }).path, result.version, journal)
      if (stale) {
        let fit = stale
        while (fit.length && size({ ...result, staleJobs: fit }) > config.limits.answerBytes) fit = fit.slice(0, -1)
        if (fit.length) result = { ...result, staleJobs: fit }
      }
    }
    // Keep discovery out of QuickJS, the operation journal and the public tool result.
    const outer = calls.get(call.id)
    if (config.guidanceRoots && outer && (outer.guidanceFiles?.size ?? 0) < guidanceCount) {
      try {
        for (const file of discoverGuidance(config, tool, args as Result)) (outer.guidanceFiles ??= new Set()).add(file)
      } catch { /* An inaccessible instruction file must not change the outcome of a tool. */ }
    }
    return { ok: true, result, ...(call.images && { images: call.images }) }
  } catch (e) {
    const { reason, ...error } = failure(e)
    // A refused publication can follow successful mkdir. Classify it before a
    // script can observe the error or emit a receipt, even if access returns.
    if (error.code === 'denied' && call.effect) {
      return { ok: false, error: { code: 'withheld', message: 'Permission refused after a possible change.' } }
    }
    if (tool === 'pc_code') return { ok: false, error }
    const details = call.createdFolders.length ? { ...error, createdFolders: call.createdFolders } : error
    return { ok: false, error: fitFailure({ ...details, reason: call.answerBytes === undefined ? undefined : reason }, answerCap(config, call)) }
  }
}

async function respond(call: Call, tool: string, args: unknown) {
  const outcome = await invoke(call, tool, args)
  try {
    if (!call.cancelled) {
      const saves = outcome.ok && !!call.commitStore
      if (saves) staged.set(call.id, call)
      send({ t: 'result', id: call.id, effect: call.effect, staged: saves, ...outcome,
        guidanceFiles: outcome.ok && call.guidanceFiles ? [...call.guidanceFiles] : undefined })
    }
  } finally {
    calls.delete(call.id)
    if (call.cancelled) send({ t: 'done', id: call.id })
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
process.stdout.on('error', () => process.exit(1))
input.on('close', () => process.exit())
input.on('line', async line => {
  if (stopping) return
  try {
    const message = JSON.parse(line)
    if (!config) {
      config = hello.parse(message)
      if (message.policyEpoch && !config.policyRoots?.length) return shutdown('Missing policy roots')
      await mark(config.mark)
      verify(config)
      try {
        journal = new Journal(config)
      } catch {
        return shutdown('Cannot open or read journal', 'journal')
      }
      jobs = new Jobs(config, journal)
      send({ t: 'ready', incarnation: config.incarnation, journalCreated: !config.journalExpected })
      return
    }
    const { id, t } = message
    if (t === 'stopJob' && config.jobEvents && message.incarnation === config.incarnation) {
      const live = jobs.live.get(message.job)
      if (live) jobs.stop(live, 'cancelled')
    } else if (t === 'call') {
      if (calls.has(id) || !Number.isFinite(message.deadline)) fail('invalid', 'Invalid call')
      const call = new Call(id, message.deadline)
      if (message.answerBytes !== undefined) {
        if (!['pc_read', 'pc_glob', 'pc_grep'].includes(message.tool) || !Number.isSafeInteger(message.answerBytes) ||
            message.answerBytes < 1 || message.answerBytes > config.limits.answerBytes) fail('invalid', 'Invalid call')
        call.answerBytes = message.answerBytes
      }
      if (message.tool === 'pc_code') {
        for (const [old, ended] of staged) if (!ended.left()) staged.delete(old)
        call.scope = message.scope ?? ''
        if (config.policyRoots) call.sync = message.sync
      }
      calls.set(id, call)
      void respond(call, message.tool, message.args)
    } else {
      const outer = calls.get(id)
      const call = message.index === undefined ? outer : outer?.inner.get(message.index)
      if (t === 'commitStore') {
        const script = staged.get(id)
        staged.delete(id)
        if (!script?.commitStore) return shutdown('Unexpected store commit')
        try {
          script.check()
          script.commitStore()
          send({ t: 'stored', id })
        } catch (e) {
          send({ t: 'stored', id, error: failure(e) })
        }
      } else if (t === 'cancel') outer?.cancel()
      else if (call?.pending && call.pending.type === t && call.pending.seq === message.seq) {
        if (t==='policy') call.approvalPending=message.approvalPending===true
        if (typeof message.ok === 'boolean') call.pending.answer(message.ok)
      }
    }
  } catch (e) {
    shutdown(failure(e).message)
  }
})


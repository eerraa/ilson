import { Worker } from 'node:worker_threads'
import { parseCodemodeSource } from '@earendil-works/pi-codemode/source'
import type { CodemodeError, CodemodeResult } from '@earendil-works/pi-codemode'
import type { Journal } from './journal.ts'
import { scriptTools } from '../tools.ts'
import { audit, Call, fail, failure, fileReads, reasonText, requestBytes, send, size } from './protocol.ts'
import type { Config, Failure, Outcome, Result } from './protocol.ts'
import { scriptOutput } from './script-output.ts'
import { grantedRoutes } from './catalog-binding.ts'
import { imageMeta, pictureBlocks } from './images.ts'
import { clip } from './call-error.ts'

const maxCalls = 512
const computeMs = 30_000
const seenImages = new Map<string, Set<string>>()
type Invoke = (call: Call, tool: string, args: unknown) => Promise<Outcome>
type Task = { index: number, tool: string, json: string | null, op?: string }
type Message = { batch: Task[] } | { result: CodemodeResult } | { limit: true }

function scriptError(error: CodemodeError, unusable: string): Failure {
  // Pi prepends the full error, which may itself contain frame-shaped lines.
  const head = error.message ? error.name + ': ' + error.message : String(error.name)
  const frames = error.stack?.startsWith(head + '\n') ? error.stack.slice(head.length + 1) : ''
  const at = /^[ \t]*at (?:[^\n]* \()?codemode\.js:(\d+)(?::\d+)?\)?$/m.exec(frames)
  const line = at ? Number(at[1]) : null
  if (error.kind === 'timeout') return { code: 'deadline', message: 'Script time limit reached', line }
  if (error.kind === 'script' && error.name === 'InternalError' && error.message === 'out of memory') {
    return { code: 'memory_limit', message: 'Script memory exhausted', line }
  }
  // A script often throws the reason another tool gave it.
  const message = error.kind === 'script' ? clip(error.message, 2000) : ''
  return { code: 'script_error', message: [message || 'Script failed', unusable].filter(Boolean).join('\n'), line }
}

export async function code(config: Config, call: Call, script: string, invoke: Invoke, journal: Journal): Promise<Result> {
  const { limits } = config
  let space = limits.answerBytes
  if (space < 160) fail('too_large', 'Answer limit too small for a script')
  const deadline = call.end - 100
  if (deadline <= Date.now()) fail('deadline', 'No time left for a script')
  const { code: body, options } = parseCodemodeSource(script)
  const { store, first, restarted } = journal.loadStore(call.scope)
  const unresolved = journal.unresolved(config.write, config.commands !== 'none')
  const state = { restarted, keys: Object.keys(store).length, ...(unresolved && { unresolved }) }
  const recovery = { worker: config.incarnation, ...state }
  // Resolve the owner's current selection for this script alone. Never mutate the
  // worker-wide grant or expose private server definitions to QuickJS.
  if (call.sync) {
    const { syncedPrograms } = await import('./sync-catalog.ts')
    call.programs = await syncedPrograms(config.stateDir,call.sync)
    call.check()
  }
  const gone: string[] = []
  const routes = grantedRoutes(call.programs ? {...config,programs:call.programs} : config, gone)
  const unusable = gone.length ? `Catalog ${gone.join(', ')} cannot be used now: the approved file is missing or changed. Tell the requester.` : ''
  const thread = new Worker(new URL('./sandbox.ts', import.meta.url), {
    workerData: { script: body, store, recovery, tools: scriptTools, routes, unusable, maxCalls, requestBytes },
    env: {}, resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 4 },
  })
  const finished = Promise.withResolvers<CodemodeResult>()
  const reads: Task[] = [], changes: Task[] = []
  const active = new Set<Promise<void>>()
  let reading = 0, changing = false, count = 0, stopped = false
  let commandSpaceReserved = false
  const timeout = () => finished.reject({ code: 'deadline', message: 'Script time limit reached' })
  const alarm = setTimeout(timeout, deadline - Date.now())
  // Only the interpreter thread's active time counts. Waiting for host I/O
  // is idle, even with multiple tools pending. A spinning VM remains active.
  const exhausted = () => thread.performance.eventLoopUtilization().active >= computeMs
  const watch = setInterval(() => { if (exhausted()) timeout() }, 100)
  call.controller.signal.addEventListener('abort', timeout, { once: true })

  async function run({ index, tool, json, op }: Task) {
    const args = json === null ? { op } : JSON.parse(json)
    const leaf = new Call(call.id, deadline)
    leaf.index = count++
    leaf.programs = call.programs
    leaf.sync = call.sync
    call.inner.set(leaf.index, leaf)
    let answer: Outcome
    try {
      await leaf.ask('inner', { tool, op, fields: audit(args ?? {}, tool) })
      const envelope = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { agent: config.agent } } }
      if (json === null || Buffer.byteLength(json) + size(envelope) - 1 > requestBytes) {
        fail('too_large', 'Inner request too large. The limit is 1 MiB')
      }
      answer = await invoke(leaf, tool, args)
    } catch (e) {
      answer = { ok: false, error: failure(e) }
    } finally {
      call.effect ||= leaf.effect
      call.inner.delete(leaf.index)
    }
    const job = answer.ok && (tool === 'pc_exec' || tool === 'pc_job') ? answer.result : undefined
    send({ t: 'innerDone', id: call.id, index: leaf.index, effect: leaf.effect, code: answer.ok ? 'ok' : answer.error.code,
      fileAudit: answer.ok ? leaf.fileAudit : undefined,
      reason: answer.ok ? undefined : reasonText(answer.error.message),
      job: config.jobEvents ? job?.job : undefined,
      command: job?.job && typeof job.status === 'string' ?
        { status: job.status, exitCode: job.code, interrupted: job.interrupted } : undefined })
    if (stopped) return
    if (Date.now() >= deadline || (answer.ok && leaf.waitClipped && answer.result.status === 'running')) return timeout()
    thread.postMessage({ index, answer: !answer.ok ? { error: answer.error } :
      answer.images ? { ...answer.result, images: answer.images } : answer.result })
  }

  function pump() {
    while (!stopped && Date.now() < deadline) {
      const read = reading < limits.scriptReads && reads[0]
      const change = !changing && changes[0]
      if (!read && !change) break
      const isRead = read && (!change || read.index < change.index)
      const task = (isRead ? reads : changes).shift()!
      if (isRead) reading++
      else changing = true
      const pending = run(task).catch(finished.reject).finally(() => {
        active.delete(pending)
        if (isRead) reading--
        else changing = false
        pump()
      })
      active.add(pending)
    }
  }

  thread.on('message', (message: Message) => {
    if (stopped) return
    if (Date.now() >= deadline || exhausted()) return timeout()
    if ('result' in message) return finished.resolve(message.result)
    if ('limit' in message) return finished.reject({ code: 'call_limit', message: 'Too many inner calls' })
    for (const task of message.batch) {
      const { tool, op, json } = task
      if (!scriptTools.some(t => t.name === tool) || task.index >= maxCalls) {
        return finished.reject({ code: 'call_limit', message: 'Inner call limit reached' })
      }
      // Reserve a complete receipt even on worker loss or a router timeout.
      space -= size({ tool, op, code: 'unknown_outcome', durationMs: 999999 }) + 1
      if (!commandSpaceReserved && (tool === 'pc_exec' || tool === 'pc_job')) {
        space -= size({ commandsOmitted: true }) - 1
        commandSpaceReserved = true
      }
      if (space < 160) return finished.reject({ code: 'too_large', message: 'No room for another receipt' })
      const read = fileReads.has(tool) ||
        (tool === 'pc_job' && (json === null || JSON.parse(json)?.cancel !== true))
      if (read) reads.push(task)
      else changes.push(task)
    }
    pump()
  })
  thread.once('error', e => finished.reject((e as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY'
    ? { code: 'memory_limit', message: 'Interpreter memory exhausted' }
    : { code: 'script_error', message: 'Interpreter failed' }))
  thread.once('exit', () => finished.reject({ code: 'script_error', message: 'Interpreter ended unexpectedly' }))
  let result
  try {
    result = await finished.promise
  } finally {
    stopped = true
    clearTimeout(alarm)
    clearInterval(watch)
    call.controller.signal.removeEventListener('abort', timeout)
    for (const leaf of call.inner.values()) leaf.cancel()
    await Promise.all([thread.terminate(), ...active])
  }
  call.check()
  const tokens = options.maxOutputTokens ?? 12288
  if (!result.ok) {
    const error = scriptError(result.error, unusable)
    const text = result.output.filter(item => item.type === 'text')
    // What was printed must not take the place of the reason.
    const room = space - size(error.message)
    if (text.length && room >= 320) {
      const { value, ...partial } = scriptOutput(config, text, null, tokens, room - 160)
      error.partial = partial
    }
    throw error
  }
  const images = pictureBlocks(result.output)
  // Keep room for a retained-output handle even at the minimum answer size.
  const notice = restarted || (first && unresolved) ?
    { recovery: unresolved && space < 192 ? { unresolved, ...(restarted && { restarted }) } : state } : {}
  let imageNotice: Record<string, unknown> = {}
  if (images.length) {
    call.images = images
    let seen = seenImages.get(call.scope)
    if (!seen) {
      if (seenImages.size >= 32) seenImages.delete(seenImages.keys().next().value!)
      seen = new Set()
      seenImages.set(call.scope, seen)
    }
    const meta = imageMeta(images, seen)
    if (space - size({ calls: [], ...notice, images: meta }) >= 160) imageNotice = { images: meta }
  }
  const answer = scriptOutput(config, result.output, result.value, tokens, space - size({ calls: [], ...notice, ...imageNotice }))
  call.check()
  const writes = result.storeWrites
  if (first || restarted || writes.delete.length || Object.keys(writes.set).length) {
    call.commitStore = () => journal.saveStore(call.scope, writes)
  }
  return { ...answer, ...notice, ...imageNotice }
}

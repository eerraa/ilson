// Trusted, local entry point. The worker never supplies paths, grant identity or the check policy.
import { openManagedPi, type ManagedPi, type ManagedTask } from './managed-pi.ts'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { assertModelId, createPiBridge, type Exchange, type Progress } from './pi-bridge.ts'
import { checkEvidence, ilsonTools } from './pi-ilson.ts'
import { modelSettings, openPiWorkflow } from './pi.ts'
import { mailbox } from './transports/files.ts'
import { createDotTransport, DotSetupStopped, type DotChannel, type DotFile, type DotReads, type DotTransport } from './transports/managed-pi-dot.ts'
import { digest } from './managed-records.ts'

type Workflow = Parameters<typeof openPiWorkflow>[0]
type Rpc = Parameters<typeof ilsonTools>[0]
type Check = { op: string, job: string, required: readonly string[], build?: Parameters<typeof checkEvidence>[5] }
type Task = Pick<Workflow, 'cwd' | 'privateDir' | 'effort' | 'persistence' | 'delegation' | 'followUps' | 'restricted' | 'allowDelegation' | 'modelId'> & {
  managed?: ManagedTask
  rpc: Rpc
  agent: string
  generation: string
  task: string
  allow: Parameters<typeof ilsonTools>[2]
  // Return false when either grant is no longer current.
  authorized(): boolean
  deadline: number
  // Exactly one transport: the dedicated exchange folder or the host's dot channel.
  exchangeDir?: string
  // The reads register under the opened session, so they are created only after it opens.
  dot?: { channel: DotChannel, conn: string, peerRef: string, files: readonly DotFile[], reads: () => DotReads, stallMs?: number }
  onProgress?: Progress
  // Managed host peers must echo the requested model and profile on each response.
  requireProfileAck?: boolean
  resume?: string
} & ({ check(): Check | undefined, evidence?: never } | { evidence: Workflow['evidence'], check?: never })

function directory(path: string) {
  const root = resolve(path)
  if (realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) throw new Error('Expected a canonical directory')
  return root
}

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

export async function openIlsonTask(options: Task) {
  // The dot reads belong to this task once created: closed exactly once, on every path.
  const held: { reads?: DotReads, closed: boolean } = { closed: false }
  const closeReads = () => {
    if (held.closed || !held.reads) return true
    try {
      held.reads.close()
      held.closed = true
    } catch { /* stays unconfirmed */ }
    return held.closed
  }
  try { return await openTask(options, held, closeReads) }
  catch (error) {
    closeReads()
    throw error
  }
}

async function openTask(options: Task, held: { reads?: DotReads }, closeReads: () => boolean) {
  const { agent, generation, task, deadline, effort, persistence, delegation, followUps, restricted, allowDelegation, resume, modelId } = options
  const allow = [...options.allow]
  const dot = options.dot
  let managed: ManagedPi | undefined
  const guard = () => {
    managed?.guard()
    if (!Number.isSafeInteger(deadline) || Date.now() >= deadline || options.authorized() !== true)
      throw new Error('Ilson task authorization ended')
  }
  guard()
  if (![agent, generation, task].every(value => value.trim())) throw new Error('Missing task identity')
  assertModelId(modelId)
  if (!dot === (options.exchangeDir === undefined)) throw new Error('Expected one exchange transport')
  if (dot && (!options.managed || !('dot' in options.managed) || options.check || !options.requireProfileAck))
    throw new Error('The dot transport requires a managed, acknowledged session')
  const cwd = directory(options.cwd), privateDir = directory(options.privateDir)
  const box = dot ? undefined : directory(options.exchangeDir!)
  const dirs = box ? [cwd, privateDir, box] : [cwd, privateDir]
  if (dirs.some((a, i) => dirs.some((b, j) => i !== j && contains(a, b)))) throw new Error('Overlapping task folders')
  const hasAxes = persistence !== undefined || delegation !== undefined
  const requestedPolicy = hasAxes
    ? { reasoning: effort, persistence: persistence ?? 'off', delegation: delegation ?? 'explicit' }
    : undefined
  // A model ID binds the session like effort. Without one the scope stays as before.
  // The dot policy also binds it: a resume under another registration or file list is refused.
  const model = [...modelId === undefined ? [] : [{ modelId }],
    ...dot ? [{ dot: 1, peerRef: dot.peerRef, files: digest(dot.files) }] : []]
  const scope = hasAxes
    ? JSON.stringify([agent, generation, task, allow, effort, !!restricted, !!allowDelegation,
        { persistence: persistence ?? 'off', delegation: delegation ?? 'explicit', followUps }, ...model])
    : JSON.stringify([agent, generation, task, allow, effort, !!restricted, !!allowDelegation, ...model])
  let transport: DotTransport | undefined
  const rpc: Rpc = async (...args) => {
    guard()
    // The stall watchdog waits while a tool runs.
    const result = transport && args[0] === 'tools/call'
      ? await transport.track(() => options.rpc(...args)) : await options.rpc(...args)
    guard()
    return result
  }
  if (options.managed && options.check) throw new Error('Managed checks require the host verifier')
  if (options.requireProfileAck && !modelId) throw new Error('Model required')
  // Each dot attempt has its own SDK session; history never carries over.
  if (dot && resume !== undefined) throw new Error('session_binding_mismatch')
  const files = box ? mailbox(box, guard, {
    requestedProfile: effort, requestedModel: options.requireProfileAck ? modelId : undefined, requestedPolicy,
  }) : undefined
  if (resume !== undefined && (basename(resume) !== resume || !/^[\w.-]+\.jsonl$/.test(resume) ||
      !lstatSync(join(privateDir, resume)).isFile() || dirname(realpathSync.native(join(privateDir, resume))) !== privateDir))
    throw new Error('Invalid session file')
  const fresh = resume === undefined ? SessionManager.create(cwd, privateDir) : undefined
  const filename = resume ?? basename(fresh!.getSessionFile()!)
  if (options.managed) managed = await openManagedPi({ managed: options.managed, generation, agent, task, scope,
    cwd, privateDir, filename, ...box && { exchangeDir: box }, resume, followUps, deadline })
  let stopFlow: (() => void) | undefined
  try {
    const reads = dot ? held.reads = dot.reads() : undefined
    const tools = await ilsonTools(rpc, agent, allow)
    const history = fresh ?? SessionManager.open(join(privateDir, filename), privateDir)
    const branch = history.getBranch()
    if (resume !== undefined && !branch.length) throw new Error('Missing session history')
    const prior = branch.flatMap(e => e.type === 'message' && e.message.role === 'assistant'
      ? e.message.content.flatMap(p => p.type === 'toolCall' ? [p.id] : []) : [])
    const taskDeadline = managed?.deadline ?? deadline
    const settings = { modelId, effort, persistence, delegation, restricted, allowDelegation, taskDeadline }
    if (dot) transport = createDotTransport({ channel: dot.channel, conn: dot.conn, runId: options.managed!.runId,
      attemptId: options.managed!.attemptId, modelId: modelId!, effort, tools, reads: reads!, guard,
      deadline: taskDeadline, stop: () => stopFlow?.(), ...dot.stallMs !== undefined && { stallMs: dot.stallMs } })
    const exchange: Exchange = transport?.exchange ?? files!.exchange
    // Dot progress names the step whose reply carried it.
    const onProgress: Progress | undefined = options.onProgress && transport
      ? (text, o) => options.onProgress!(text, { ...o, ...transport!.position() }) : options.onProgress
    const flow = await openPiWorkflow({
      cwd, privateDir, history, scope, tools, effort, persistence, delegation, managed, taskDeadline,
      checkAuthorized: guard, followUps, restricted, allowDelegation, enabled: true, modelId,
      ...transport && { continuable: transport.continuable },
      receive: createPiBridge(exchange, prior, modelSettings(settings), onProgress),
      async evidence(answer) {
        guard()
        const pin = options.check?.()
        const result = options.evidence ? await options.evidence(answer)
          : pin ? await checkEvidence(rpc, agent, pin.op, pin.job, pin.required, pin.build)
          : { status: 'missing' as const, revision: '' }
        guard()
        return result
      },
    })
    let busy = false, disposing: string | false | undefined = false, aborted = false
    stopFlow = () => { void flow.session.abort().catch(() => {}) }
    // reason 'done' marks a normal end. Any other value names why the session ended.
    // Returns the recorded dot state: undefined when the cleanup is not confirmed.
    function dispose(reason?: string): 'closed' | 'aborted' | undefined {
      if (managed && busy) { disposing = reason; return }
      let cleaned = false, recorded: 'closed' | 'aborted' | undefined
      try {
        flow.session.dispose()
        if (transport) {
          transport.close(reason ?? (aborted ? 'aborted' : 'error'))
          cleaned = closeReads() && !transport.pending()
        }
      } finally {
        const state = !dot ? undefined : cleaned ? reason === 'done' ? 'closed' as const : 'aborted' as const : undefined
        try { recorded = managed?.dispose(state) } finally { transport?.notify() }
      }
      return recorded
    }
    // A dot run that ends without a candidate. With nothing released left in flight the
    // stop is known; anything else keeps the attempt uncertain. A thrown error counts
    // only when the transport itself ended the session.
    let stopped: 'clean' | 'uncertain' | undefined
    function stop(threw = false) {
      if (transport!.clean() && (!threw || transport!.ended())) {
        try {
          managed?.stopClean()
          stopped = 'clean'
          return
        } catch { /* recorded as uncertain below */ }
      }
      stopped = 'uncertain'
      managed?.interrupt(aborted)
    }
    async function run(prompt: string) {
      if (busy) throw new Error('Pi session busy')
      busy = true
      aborted = false
      try {
        guard()
        const result = await flow.run(prompt)
        files?.finish(result.status)
        if (transport) { if (result.status !== 'candidate') stop() }
        else if (result.status === 'interrupted') managed?.interrupt(aborted)
        return result
      } catch (error) {
        if (transport) stop(true)
        else managed?.interrupt(aborted)
        throw error
      } finally {
        busy = false
        if (disposing !== false) dispose(disposing)
      }
    }
    return { run, compact: flow.compact, filename,
      abort: () => { aborted = true; return flow.session.abort() }, dispose,
      // Why a dot session ended, if it did, and whether nothing was left in flight.
      ended: () => transport?.ended(), stopped: () => stopped }
  } catch (error) {
    if (managed) {
      // No turn has left yet. A dot setup failure with its reads closed is a known stop.
      transport?.close('setup_failed')
      const cleaned = closeReads()
      let clean = !!dot && cleaned, recorded: 'closed' | 'aborted' | undefined
      try {
        if (clean) {
          try { managed.stopClean() } catch { clean = false }
        }
        if (!clean) managed.interrupt(false)
      } finally {
        try { recorded = managed.dispose(dot && cleaned ? 'aborted' : undefined) } finally { transport?.notify() }
      }
      if (clean && recorded === 'aborted') throw new DotSetupStopped(error)
    }
    throw error
  }
}

// Trusted, local entry point. The worker never supplies paths, grant identity or the check policy.
import { openManagedPi, type ManagedPi, type ManagedTask } from './managed-pi.ts'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { assertModelId, createPiBridge, type Progress } from './pi-bridge.ts'
import { checkEvidence, ilsonTools } from './pi-ilson.ts'
import { modelSettings, openPiWorkflow } from './pi.ts'
import { mailbox } from './transports/files.ts'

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
  // The dedicated folder the turns and replies travel through.
  exchangeDir: string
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
  const { agent, generation, task, deadline, effort, persistence, delegation, followUps, restricted, allowDelegation, resume, modelId } = options
  const allow = [...options.allow]
  let managed: ManagedPi | undefined
  const guard = () => {
    managed?.guard()
    if (!Number.isSafeInteger(deadline) || Date.now() >= deadline || options.authorized() !== true)
      throw new Error('Ilson task authorization ended')
  }
  guard()
  if (![agent, generation, task].every(value => value.trim())) throw new Error('Missing task identity')
  assertModelId(modelId)
  const cwd = directory(options.cwd), privateDir = directory(options.privateDir), box = directory(options.exchangeDir)
  const dirs = [cwd, privateDir, box]
  if (dirs.some((a, i) => dirs.some((b, j) => i !== j && contains(a, b)))) throw new Error('Overlapping task folders')
  const hasAxes = persistence !== undefined || delegation !== undefined
  const requestedPolicy = hasAxes
    ? { reasoning: effort, persistence: persistence ?? 'off', delegation: delegation ?? 'explicit' }
    : undefined
  // A model ID binds the session like effort. Without one the scope stays as before.
  const model = modelId === undefined ? [] : [{ modelId }]
  const scope = hasAxes
    ? JSON.stringify([agent, generation, task, allow, effort, !!restricted, !!allowDelegation,
        { persistence: persistence ?? 'off', delegation: delegation ?? 'explicit', followUps }, ...model])
    : JSON.stringify([agent, generation, task, allow, effort, !!restricted, !!allowDelegation, ...model])
  const rpc: Rpc = async (...args) => {
    guard()
    const result = await options.rpc(...args)
    guard()
    return result
  }
  if (options.managed && options.check) throw new Error('Managed checks require the host verifier')
  if (options.requireProfileAck && !modelId) throw new Error('Model required')
  const { exchange, finish } = mailbox(box, guard, {
    requestedProfile: effort, requestedModel: options.requireProfileAck ? modelId : undefined, requestedPolicy,
  })
  if (resume !== undefined && (basename(resume) !== resume || !/^[\w.-]+\.jsonl$/.test(resume) ||
      !lstatSync(join(privateDir, resume)).isFile() || dirname(realpathSync.native(join(privateDir, resume))) !== privateDir))
    throw new Error('Invalid session file')
  const fresh = resume === undefined ? SessionManager.create(cwd, privateDir) : undefined
  const filename = resume ?? basename(fresh!.getSessionFile()!)
  if (options.managed) managed = await openManagedPi({ managed: options.managed, generation, agent, task, scope,
    cwd, privateDir, filename, exchangeDir: box, resume, followUps, deadline })
  try {
    const tools = await ilsonTools(rpc, agent, allow)
    const history = fresh ?? SessionManager.open(join(privateDir, filename), privateDir)
    const branch = history.getBranch()
    if (resume !== undefined && !branch.length) throw new Error('Missing session history')
    const prior = branch.flatMap(e => e.type === 'message' && e.message.role === 'assistant'
      ? e.message.content.flatMap(p => p.type === 'toolCall' ? [p.id] : []) : [])
    const taskDeadline = managed?.deadline ?? deadline
    const settings = { modelId, effort, persistence, delegation, restricted, allowDelegation, taskDeadline }
    const flow = await openPiWorkflow({
      cwd, privateDir, history, scope, tools, effort, persistence, delegation, managed, taskDeadline,
      checkAuthorized: guard, followUps, restricted, allowDelegation, enabled: true, modelId,
      receive: createPiBridge(exchange, prior, modelSettings(settings), options.onProgress),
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
    let busy = false, disposing = false, aborted = false
    function dispose() {
      if (managed && busy) { disposing = true; return }
      try { flow.session.dispose() } finally { managed?.dispose() }
    }
    async function run(prompt: string) {
      if (busy) throw new Error('Pi session busy')
      busy = true
      aborted = false
      try {
        guard()
        const result = await flow.run(prompt)
        finish(result.status)
        if (result.status === 'interrupted') managed?.interrupt(aborted)
        return result
      } catch (error) {
        managed?.interrupt(aborted)
        throw error
      } finally {
        busy = false
        if (disposing) dispose()
      }
    }
    return { run, compact: flow.compact, filename,
      abort: () => { aborted = true; return flow.session.abort() }, dispose }
  } catch (error) {
    try { managed?.interrupt(false) } finally { managed?.dispose() }
    throw error
  }
}

// Trusted host entry point. The connector never loads the SDK or starts a model.
// Pi owns the turn and tool loop. A host supplies the transport and scoped tools.
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createAssistantMessageEventStream, createProvider } from '@earendil-works/pi-ai'
import type { AssistantMessage, Model, StreamFunction, ToolCall, TranscriptContext } from '@earendil-works/pi-ai'
import { createAgentSession, createExtensionRuntime, findCutPoint, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { ResourceLoader, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { modelInstruction, trustedAddendum, type ModelGuidance } from './pi-bridge.ts'
import { composeHarness, reviewGuide, type Delegation, type Effort, type HarnessInput, type Persistence } from '../effort.ts'

type Reply = string | readonly ToolCall[]
export type ReviewOutcome = 'unchanged' | 'improved' | 'regressed' | 'blocked' | 'interrupted'
type Evidence = {
  // Digest the assigned inputs, checks and outputs. Never accept the model's verdict.
  revision: string
  checked?: string
  status: 'candidate' | 'passed' | 'missing' | 'failed' | 'blocked' | 'interrupted'
  op?: string
  review?: ReviewOutcome
}
type Host = {
  managed?: import('./managed-pi.ts').ManagedPi
  cwd: string
  privateDir: string
  tools: ToolDefinition[]
  receive(context: TranscriptContext, signal?: AbortSignal): Promise<Reply>
  evidence(answer: string): Promise<Evidence>
  // Use a different scope for each grant generation and task.
  scope: string
  history?: SessionManager
  enabled: boolean
  effort: Effort
  persistence?: Persistence
  delegation?: Delegation
  taskDeadline?: number
  checkAuthorized?: () => void
  now?: () => number
  restricted?: boolean
  allowDelegation?: boolean
  // Optional ID of the model the host runs, for example openai/gpt-6.2-astra. Omit it to keep
  // the model-neutral prompt. Never take it from a peer reply, tool result or transcript.
  modelId?: string
  // An explicit host budget, independent of the number of checks the worker can run.
  followUps: number
  // False once the host's model calls are spent (the last reply was final-only or none
  // remain). Checked before any follow-up or review is reserved. Never a budget charge.
  continuable?: () => boolean
}
const model: Model<'ilson'> = {
  id: 'host', name: 'Host transport', api: 'ilson', provider: 'ilson', baseUrl: '',
  input: ['text', 'image'], contextWindow: 256000, maxTokens: 32000, reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

// A disconnected host is an error, never a synthetic completion or a retry of an effect.
function transport(receive: Host['receive']): StreamFunction {
  return (_, context, options) => {
    const stream = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content: [], timestamp: Date.now(), stopReason: 'stop',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
    }
    stream.push({ type: 'start', partial: { ...message } })
    void (async () => {
      const reply = await receive(context, options?.signal)
      options?.signal?.throwIfAborted()
      const isText = typeof reply === 'string'
      if (!isText && (!reply.length || new Set(reply.map(x => x.id)).size !== reply.length)) throw new Error()
      message.stopReason = isText ? 'stop' : 'toolUse'
      message.content = isText ? [{ type: 'text', text: reply }] : [...reply]
      stream.push({ type: 'done', reason: message.stopReason, message })
    })().catch(() => {
      message.stopReason = options?.signal?.aborted ? 'aborted' : 'error'
      message.errorMessage = 'Host transport interrupted. Reconcile outstanding operations before resuming.'
      stream.push({ type: 'error', reason: message.stopReason, error: message })
    })
    return stream
  }
}

// No ambient user or project extensions, credentials, shell, or automatic skill loading.
// Approved skills and MCP servers remain reachable through the assigned Ilson tools.
function resources(guidance: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    // A replacement prompt suppresses Pi's tool snippets and guidelines.
    getSystemPrompt: () => undefined, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [trustedAddendum(guidance)],
    getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  }
}

// Only what the host applies: the requested effort, its persistence, the actual delegation
// permission and the task deadline. Pass the same values to createPiBridge.
export function modelSettings(host: Pick<Host, 'modelId' | 'effort' | 'persistence' | 'delegation' |
    'restricted' | 'allowDelegation' | 'taskDeadline'> & { enabled?: boolean }): ModelGuidance {
  if (host.modelId === undefined || host.enabled === false) return {}
  const restricted = host.restricted === true
  return {
    modelId: host.modelId, effort: host.effort, restricted,
    allowDelegation: host.allowDelegation === true && !restricted && host.delegation !== 'none',
    ...(host.delegation === 'proactive' && { proactive: true }),
    ...(host.persistence !== undefined && { persistence: host.persistence }),
    ...(host.taskDeadline !== undefined && { taskDeadline: host.taskDeadline }),
  }
}

export async function openPiWorkflow(host: Host) {
  const { cwd, privateDir, tools, followUps } = host
  const names = new Set(tools.map(t => t.name))
  if (!names.size || names.size !== tools.length || tools.some(t => !/^[a-z][a-z0-9_]*$/.test(t.name)) ||
      !Number.isSafeInteger(followUps) || followUps < 0) throw new Error('Invalid Pi workflow settings')
  const hasAxes = host.persistence !== undefined || host.delegation !== undefined
  if (hasAxes && (host.effort === 'ultra' || host.effort === 'persistent'))
    throw new Error('Preset and policy axes are exclusive')
  const guidance = modelInstruction(modelSettings(host))
  const history = host.history ?? SessionManager.inMemory(cwd)
  if (resolve(history.getCwd()) !== resolve(cwd)) throw new Error('Unexpected session workspace')
  if (!host.scope?.trim()) throw new Error('Missing workflow scope')
  const scope = createHash('sha256').update(host.scope).digest('hex')
  const branch = history.getBranch()
  const binding = branch.find(e => e.type === 'custom' && e.customType === 'ilson.scope')
  if (branch.length && (binding?.type !== 'custom' || binding.data !== scope)) throw new Error('Unexpected workflow scope')
  if (!binding) history.appendCustomEntry('ilson.scope', scope)
  const runtime = await ModelRuntime.create({ authPath: join(privateDir, 'offline.json'), modelsPath: null, allowModelNetwork: false })
  const stream = transport(host.receive)
  runtime.registerNativeProvider(createProvider({
    id: model.provider, models: [model], auth: { apiKey: { name: 'Host', resolve: async () => ({ auth: {} }) } },
    api: { stream, streamSimple: stream },
  }))
  const { session } = await createAgentSession({
    cwd, agentDir: privateDir, model, modelRuntime: runtime, sessionManager: history, resourceLoader: resources(guidance),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
    tools: [...names], customTools: tools,
  })
  const { agent } = session
  if (agent.state.tools.length !== names.size || agent.state.tools.some(t => !names.has(t.name))) {
    session.dispose()
    throw new Error('Unexpected Pi tool set')
  }
  agent.streamFunction = stream
  const initialEffort = host.effort
  const policyAxes = {
    ...(host.persistence !== undefined && { persistence: host.persistence }),
    ...(host.delegation !== undefined && { delegation: host.delegation }),
    ...(host.taskDeadline !== undefined && { taskDeadline: host.taskDeadline }),
  }
  const settings = { restricted: host.restricted, allowDelegation: host.allowDelegation }
  const now = host.now ?? Date.now
  let event: 'resume' | 'turn' | 'compact' = branch.some(e => e.type === 'message') ? 'resume' : 'turn'
  let guide: ReturnType<typeof composeHarness>
  let outcome: Evidence | undefined
  let fatalError: unknown
  let pending: string | undefined
  let remaining = followUps
  let running = false
  let policyRecorded = branch.some(e => e.type === 'custom' && e.customType === 'ilson.policy')
  const reviews = host.managed ? history.getEntries() : branch
  const lastReview = reviews.findLast(e => e.type === 'custom' && e.customType === 'ilson.review')
  const lastReviewData = lastReview?.type === 'custom' ? lastReview.data as { status?: string; baseRevision?: string } | undefined : undefined
  if (lastReviewData?.status === 'started') {
    history.appendCustomEntry('ilson.review', {
      status: 'interrupted', baseRevision: lastReviewData.baseRevision ?? '', evidenceStatus: 'interrupted',
    })
  }
  const reviewState: {
    used: boolean
    active?: { baseRevision: string }
    outcome?: ReviewOutcome
  } = { used: host.managed?.reviewUsed(!!lastReview) ?? !!lastReview }
  function recordInterruptedReview() {
    if (!reviewState.active) return
    history.appendCustomEntry('ilson.review', {
      status: 'interrupted', baseRevision: reviewState.active.baseRevision, evidenceStatus: 'interrupted',
    })
    reviewState.active = undefined
  }
  function finishInterrupted(base: Evidence) {
    const interrupted: Evidence = { ...base, status: 'interrupted' }
    history.appendCustomEntry('ilson.evidence', interrupted)
    if (reviewState.active) {
      recordInterruptedReview()
      reviewState.outcome = 'interrupted'
      outcome = { ...interrupted, review: 'interrupted' }
    } else {
      outcome = reviewState.outcome ? { ...interrupted, review: reviewState.outcome } : interrupted
    }
    return { action: 'end' as const }
  }
  function assertAuthorized() {
    try {
      host.checkAuthorized?.()
    } catch (err) {
      fatalError = err
      throw err
    }
  }
  const finish = agent.finishTurn
  agent.finishTurn = async (turn, signal) => {
    const original = await finish?.(turn, signal)
    const { message } = turn
    if (message.stopReason !== 'stop' || message.content.some(x => x.type === 'toolCall')) return original ?? undefined
    if (signal?.aborted) return finishInterrupted({ revision: '', status: 'interrupted' })
    const answer = message.content.map(x => x.type === 'text' ? x.text : '').join('\n')
    let evidence: Evidence
    try {
      evidence = await host.evidence(answer)
    } catch (err) {
      if (signal?.aborted) return finishInterrupted({ revision: '', status: 'interrupted' })
      fatalError = err
      throw err
    }
    if (signal?.aborted) return finishInterrupted(evidence)
    // A well-formed managed submission is ready for the separate owner verifier.
    // It is never a passing receipt and never starts a post-verification review.
    if (evidence.status === 'candidate') {
      if (!host.managed || reviewState.active) throw new Error('Unexpected submission candidate')
      assertAuthorized()
      history.appendCustomEntry('ilson.evidence', evidence)
      outcome = evidence
      return { action: 'end' }
    }
    if (reviewState.active) {
      assertAuthorized()
      if (host.taskDeadline !== undefined && now() >= host.taskDeadline) return finishInterrupted(evidence)
    }
    const valid = evidence.status === 'passed' && !!evidence.revision && evidence.checked === evidence.revision
    const blocked = evidence.status === 'blocked' || evidence.status === 'interrupted'
    outcome = !valid && evidence.status === 'passed' ? { ...evidence, status: 'missing' } : evidence
    history.appendCustomEntry('ilson.evidence', outcome)
    if (reviewState.active) {
      const { baseRevision } = reviewState.active
      reviewState.active = undefined
      const reviewOutcome: ReviewOutcome = blocked
        ? (outcome.status === 'blocked' ? 'blocked' : 'interrupted')
        : valid ? (outcome.revision === baseRevision ? 'unchanged' : 'improved') : 'regressed'
      reviewState.outcome = reviewOutcome
      history.appendCustomEntry('ilson.review', {
        status: reviewOutcome, baseRevision, revision: outcome.revision, evidenceStatus: outcome.status,
      })
      outcome = { ...outcome, review: reviewOutcome }
    } else if (reviewState.outcome) {
      outcome = { ...outcome, review: reviewState.outcome }
    }
    const canReview = !reviewState.outcome && valid && guide.state.persistence === 'review' && !reviewState.used &&
      original?.action !== 'end' && !signal?.aborted && host.continuable?.() !== false &&
      (host.taskDeadline === undefined || now() < host.taskDeadline)
    if (canReview) {
      assertAuthorized()
      if (host.continuable?.() === false) return { action: 'end' }
      if (host.managed && !host.managed.reserve('review', outcome.revision)) return { action: 'end' }
      reviewState.used = true
      reviewState.active = { baseRevision: outcome.revision }
      history.appendCustomEntry('ilson.review', { status: 'started', baseRevision: outcome.revision })
      guide = composeHarness({ ...settings, ...policyAxes, previous: guide.state, event: 'step',
        completion: 'verified' }, host.enabled, now())
      pending = [reviewGuide, 'Passed revision: ' + outcome.revision, 'Current evidence: ' + JSON.stringify(outcome)].join('\n')
      return { action: 'continue' }
    }
    guide = composeHarness({ ...settings, ...policyAxes, previous: guide.state, event: 'step',
      completion: blocked ? 'blocked' : valid ? 'verified' : 'missing' }, host.enabled, now())
    if (blocked || original?.action === 'end') return { action: 'end' }
    if (guide.next !== 'continue') return original ?? undefined
    // No further model call: end without charging or exhausting the follow-up ledger.
    if (host.continuable?.() === false) return { action: 'end' }
    if (remaining === 0) {
      host.managed?.noAllowance()
      return original ?? undefined
    }
    if (signal?.aborted || (host.taskDeadline !== undefined && now() >= host.taskDeadline)) return { action: 'end' }
    assertAuthorized()
    if (host.continuable?.() === false) return { action: 'end' }
    if (host.managed && !host.managed.reserve('follow_up', outcome.revision)) return { action: 'end' }
    remaining--
    pending = [...guide.instructions, 'Current evidence: ' + JSON.stringify(outcome)].join('\n')
    return { action: 'continue' }
  }
  const prepare = agent.prepareNextTurnWithContext
  agent.prepareNextTurnWithContext = async (turn, signal) => {
    const snapshot = await prepare?.(turn, signal)
    if (!pending) return snapshot
    // Reserved guidance must not open a model call the host no longer allows.
    if (host.continuable?.() === false) {
      pending = undefined
      fatalError = new Error('Model calls exhausted')
      throw fatalError
    }
    const text = pending
    pending = undefined
    return { ...snapshot, messages: [...(snapshot?.messages ?? []), { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }] }
  }
  async function run(task: string, turn: Omit<HarnessInput, 'previous' | 'event' | 'restricted' | 'allowDelegation' | 'completion' | 'persistence' | 'delegation' | 'taskDeadline'> = {}) {
    if ('persistence' in turn || 'delegation' in turn || 'taskDeadline' in turn)
      throw new Error('Policy axes are fixed per workflow scope')
    if (running || !session.isIdle) throw new Error('Pi session busy')
    running = true
    try {
      pending = undefined
      remaining = host.managed?.allowance() ?? followUps
      outcome = undefined
      fatalError = undefined
      reviewState.active = undefined
      reviewState.outcome = undefined
      const plan = composeHarness({ ...turn, ...settings, ...policyAxes,
        effort: turn.effort ?? guide?.state.selected ?? initialEffort,
        previous: guide?.state, event }, host.enabled, now())
      // Do not consume the pending resume or guidance for a turn that never starts.
      if (plan.next === 'blocked') return { revision: '', status: 'blocked' } as const
      // The SDK addendum and its trusted bridge projection are fixed at session creation.
      // A turn override or a fallback must never silently use another profile's rules.
      if (guidance && (plan.state.selected !== initialEffort ||
          (plan.state.mode === 'plan' && (settings.allowDelegation || initialEffort === 'persistent' ||
            (policyAxes.persistence && policyAxes.persistence !== 'off')))))
        throw new Error('Model guidance requires a new workflow for this policy change')
      guide = plan
      if (hasAxes && !policyRecorded) {
        policyRecorded = true
        history.appendCustomEntry('ilson.policy', {
          requested: { effort: initialEffort, persistence: host.persistence ?? 'off', delegation: host.delegation ?? 'explicit' },
          effective: { active: plan.state.active, persistence: plan.state.persistence ?? 'off',
            delegation: plan.state.delegation, budgetStart: plan.state.budgetStart },
        })
      }
      const lastReceipt = event !== 'turn' && history.getBranch().findLast(e => e.type === 'custom' && e.customType === 'ilson.evidence')
      const pinned = lastReceipt && lastReceipt.type === 'custom'
        ? ['Prior receipt (recheck before use): ' + JSON.stringify(lastReceipt.data)] : []
      event = 'resume'
      try {
        await session.prompt([...guide.instructions, ...pinned, task].join('\n'), { expandPromptTemplates: false })
      } catch (err) {
        recordInterruptedReview()
        throw err
      }
      if (fatalError !== undefined) {
        recordInterruptedReview()
        throw fatalError
      }
      const last = session.messages.at(-1)
      if (!outcome || last?.role !== 'assistant' || last.stopReason !== 'stop') {
        recordInterruptedReview()
        throw new Error('Incomplete Pi workflow')
      }
      const finalOutcome = outcome as Evidence
      event = finalOutcome.status === 'interrupted' ? 'resume' : 'turn'
      return finalOutcome
    } finally { running = false }
  }
  // A host-provided summary needs no additional model call. Custom entries remain
  // outside the summary and are reattached as historical evidence on the next turn.
  function compact(summary: string, tokensBefore: number, keepRecentTokens = 0) {
    if (running || !session.isIdle || !summary.trim() || !Number.isSafeInteger(tokensBefore) || tokensBefore < 0 ||
        !Number.isSafeInteger(keepRecentTokens) || keepRecentTokens < 0)
      throw new Error('Cannot compact this session')
    host.managed?.guard()
    const entries = history.getBranch()
    const start = entries.findLastIndex(e => e.type === 'compaction') + 1
    const cut = keepRecentTokens && start < entries.length
      ? findCutPoint(entries, start, entries.length, keepRecentTokens) : undefined
    history.appendCompaction(summary, cut ? entries[cut.firstKeptEntryIndex]?.id ?? null : null, tokensBefore)
    session.refreshContext()
    event = 'compact'
  }
  return { session, run, compact }
}

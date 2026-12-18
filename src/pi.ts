// Trusted host entry point. The connector never loads the SDK or starts a model.
// Pi owns the turn and tool loop. A host supplies the transport and scoped tools.
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createAssistantMessageEventStream, createProvider } from '@earendil-works/pi-ai'
import type { AssistantMessage, Model, StreamFunction, ToolCall, TranscriptContext } from '@earendil-works/pi-ai'
import { createAgentSession, createExtensionRuntime, findCutPoint, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { ResourceLoader, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { grantInstruction } from './pi-bridge.ts'
import { composeHarness, type Effort, type HarnessInput } from './effort.ts'

type Reply = string | readonly ToolCall[]
type Evidence = {
  // Digest the assigned inputs, checks and outputs. Never accept the model's verdict.
  revision: string
  checked?: string
  status: 'passed' | 'missing' | 'failed' | 'blocked' | 'interrupted'
  op?: string
}
type Host = {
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
  restricted?: boolean
  allowDelegation?: boolean
  // An explicit host budget, independent of the number of checks the worker can run.
  followUps: number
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
function resources(): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    // A replacement prompt suppresses Pi's tool snippets and guidelines.
    getSystemPrompt: () => undefined, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [grantInstruction],
    getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  }
}

export async function openPiWorkflow(host: Host) {
  const { cwd, privateDir, tools, followUps } = host
  const names = new Set(tools.map(t => t.name))
  if (!names.size || names.size !== tools.length || tools.some(t => !/^[a-z][a-z0-9_]*$/.test(t.name)) ||
      !Number.isSafeInteger(followUps) || followUps < 0) throw new Error('Invalid Pi workflow settings')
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
    cwd, agentDir: privateDir, model, modelRuntime: runtime, sessionManager: history, resourceLoader: resources(),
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
  const settings = { restricted: host.restricted, allowDelegation: host.allowDelegation }
  let event: 'resume' | 'turn' | 'compact' = branch.some(e => e.type === 'message') ? 'resume' : 'turn'
  let guide: ReturnType<typeof composeHarness>
  let outcome: Evidence | undefined
  let pending: string | undefined
  let remaining = followUps
  let running = false
  const finish = agent.finishTurn
  agent.finishTurn = async (turn, signal) => {
    const original = await finish?.(turn, signal)
    const { message } = turn
    if (message.stopReason !== 'stop' || message.content.some(x => x.type === 'toolCall')) return original ?? undefined
    const answer = message.content.map(x => x.type === 'text' ? x.text : '').join('\n')
    const evidence = await host.evidence(answer)
    const valid = evidence.status === 'passed' && !!evidence.revision && evidence.checked === evidence.revision
    const blocked = evidence.status === 'blocked' || evidence.status === 'interrupted'
    outcome = !valid && evidence.status === 'passed' ? { ...evidence, status: 'missing' } : evidence
    history.appendCustomEntry('ilson.evidence', outcome)
    guide = composeHarness({ ...settings, previous: guide.state, event: 'step',
      completion: blocked ? 'blocked' : valid ? 'verified' : 'missing' }, host.enabled)
    if (blocked || original?.action === 'end') return { action: 'end' }
    if (guide.next !== 'continue' || remaining === 0) return original ?? undefined
    remaining--
    pending = [...guide.instructions, 'Current evidence: ' + JSON.stringify(outcome)].join('\n')
    return { action: 'continue' }
  }
  const prepare = agent.prepareNextTurnWithContext
  agent.prepareNextTurnWithContext = async (turn, signal) => {
    const snapshot = await prepare?.(turn, signal)
    if (!pending) return snapshot
    const text = pending
    pending = undefined
    return { ...snapshot, messages: [...(snapshot?.messages ?? []), { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }] }
  }
  async function run(task: string, turn: Omit<HarnessInput, 'previous' | 'event' | 'restricted' | 'allowDelegation' | 'completion'> = {}) {
    if (running || !session.isIdle) throw new Error('Pi session busy')
    running = true
    try {
      pending = undefined
      remaining = followUps
      outcome = undefined
      const plan = composeHarness({ ...turn, ...settings, effort: turn.effort ?? guide?.state.selected ?? initialEffort,
        previous: guide?.state, event }, host.enabled)
      // Do not consume the pending resume or guidance for a turn that never starts.
      if (plan.next === 'blocked') return { revision: '', status: 'blocked' } as const
      guide = plan
      const lastReceipt = event !== 'turn' && history.getBranch().findLast(e => e.type === 'custom' && e.customType === 'ilson.evidence')
      const pinned = lastReceipt && lastReceipt.type === 'custom'
        ? ['Prior receipt (recheck before use): ' + JSON.stringify(lastReceipt.data)] : []
      event = 'resume'
      await session.prompt([...guide.instructions, ...pinned, task].join('\n'), { expandPromptTemplates: false })
      const last = session.messages.at(-1)
      if (!outcome || last?.role !== 'assistant' || last.stopReason !== 'stop') throw new Error('Incomplete Pi workflow')
      event = 'turn'
      return outcome as Evidence
    } finally { running = false }
  }
  // A host-provided summary needs no additional model call. Custom entries remain
  // outside the summary and are reattached as historical evidence on the next turn.
  function compact(summary: string, tokensBefore: number, keepRecentTokens = 0) {
    if (running || !session.isIdle || !summary.trim() || !Number.isSafeInteger(tokensBefore) || tokensBefore < 0 ||
        !Number.isSafeInteger(keepRecentTokens) || keepRecentTokens < 0)
      throw new Error('Cannot compact this session')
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

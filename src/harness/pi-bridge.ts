// One bridge per task. Pi owns the loop; the host supplies the exchange.
import { randomUUID } from 'node:crypto'
import { getCurrentSystemMessage, type ToolCall, type TranscriptContext } from '@earendil-works/pi-ai'
import { codexGuidance } from '../guidance/codex-guidance.ts'

type Message = { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean }
type Packet = {
  id: string
  tools: readonly { name: string, description: string, parameters: unknown }[]
  instructions: string[]
  messages: readonly Message[]
}
type Reply = string | readonly ToolCall[]
export type BridgePacket = Packet
export type BridgeResponse = { id: string, reply: Reply, progress?: string }
// A two-phase exchange may check a reply with the bridge's own rules before it
// resolves, and learns once whether the bridge then accepted the reply it resolved with.
export type ExchangeHooks = { check(response: BridgeResponse): void }
export type Exchange = (packet: Packet, signal?: AbortSignal, hooks?: ExchangeHooks) =>
  Promise<BridgeResponse & { settle?: (accepted: boolean) => void }>
export type Progress = (text: string, options: {kind:'report', step?: number, packetId?: string}) => void
export const grantInstruction = 'Use only the assigned tools within the current grant.'

// Settings the trusted host actually applied. Never pass text from a peer, tool or transcript.
export type ModelGuidance = {
  modelId?: string
  effort?: string
  persistence?: string
  restricted?: boolean
  allowDelegation?: boolean
  proactive?: boolean
  taskDeadline?: number
}
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export function assertModelId(modelId: unknown): asserts modelId is string | undefined {
  if (modelId !== undefined && (typeof modelId !== 'string' || !modelIdPattern.test(modelId)))
    throw new Error('Invalid model ID')
}

// Returns an empty string without a model ID or for a model without guidance.
export function modelInstruction(settings: ModelGuidance = {}) {
  const { modelId, effort, persistence, restricted, allowDelegation, taskDeadline } = settings
  assertModelId(modelId)
  if (modelId === undefined) return ''
  const text = codexGuidance(modelId, effort, {
    proactive: settings.proactive === true,
    ...(persistence !== undefined && { persistence }),
    ...(restricted !== undefined && { restricted }),
    ...(allowDelegation !== undefined && { allowDelegation }),
    ...(taskDeadline !== undefined && { taskDeadline }),
  })
  return typeof text === 'string' ? text.trim() : ''
}

// The only addendum the bridge forwards. Pi wraps it in <addendum> unchanged.
export function trustedAddendum(guidance = '') {
  return guidance ? grantInstruction + '\n\n' + guidance : grantInstruction
}

function publicCall({ id, name, arguments: args }: ToolCall): ToolCall {
  return { type: 'toolCall', id, name, arguments: structuredClone(args) }
}

function project(ctx: TranscriptContext, used: Set<string>, guidance: string): Packet {
  const system = getCurrentSystemMessage(ctx.messages)
  const tools = (system?.toolsAdded ?? []).map(({ name, description, parameters }) =>
    ({ name, description, parameters: structuredClone(parameters) }))
  const sections = system?.sections
  const instructions = [sections?.tools, sections?.rules].filter((s): s is string => typeof s === 'string' && !!s.trim())
  const grant = grantInstruction
  const section = (key: string) => {
    const text = sections?.[key]?.trim()
    const open = '<' + key + '>', close = '</' + key + '>'
    return { text, inner: text?.startsWith(open) && text.endsWith(close) ? text.slice(open.length, -close.length).trim() : undefined }
  }
  // Forward only exact host text. Anything added or changed forwards neither part.
  if (guidance && section('addendum').inner === trustedAddendum(guidance)) instructions.push(grant, guidance)
  else for (const key of ['preamble', 'addendum']) {
    const { text, inner } = section(key)
    if (text === grant || inner === grant) {
      instructions.push(grant)
      break
    }
  }
  const messages: Message[] = []
  for (const m of ctx.messages) {
    const { role } = m
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') continue
    if (typeof m.content === 'string') {
      messages.push({ role, content: m.content })
      continue
    }
    const content: unknown[] = []
    for (const part of m.content) {
      if (part.type === 'text') content.push({ type: 'text', text: part.text })
      if (part.type === 'image') content.push({ type: 'image', data: part.data, mimeType: part.mimeType })
      if (part.type === 'toolCall') {
        used.add(part.id)
        content.push(publicCall(part))
      }
    }
    if (role === 'toolResult') {
      const { toolCallId, toolName, isError } = m
      used.add(toolCallId)
      messages.push({ role, toolCallId, toolName, isError, content })
    } else if (content.length) messages.push({ role, content })
  }
  return { id: randomUUID(), tools, instructions, messages }
}

function validate(reply: Reply, allowed: Set<string>, used: Set<string>, commit = true): Reply {
  if (typeof reply === 'string' && reply.trim()) return reply
  if (!Array.isArray(reply) || !reply.length) throw new Error('Empty Pi reply')
  const ids = new Set<string>()
  const calls: ToolCall[] = []
  for (const item of reply) {
    if (item?.type !== 'toolCall') throw new Error('Invalid Pi tool call')
    const call = publicCall(item)
    if (typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id) ||
        used.has(call.id) || !allowed.has(call.name) || !call.arguments || typeof call.arguments !== 'object' ||
        Array.isArray(call.arguments)) throw new Error('Invalid Pi tool call')
    ids.add(call.id)
    calls.push(call)
  }
  if (commit) for (const id of ids) used.add(id)
  return calls
}

export function createPiBridge(exchange: Exchange, priorCalls: Iterable<string> = [], model: ModelGuidance = {},
    onProgress?: Progress) {
  const used = new Set(priorCalls)
  const guidance = modelInstruction(model)
  let busy = false
  async function request(ctx: TranscriptContext, signal?: AbortSignal): Promise<Reply> {
    if (busy) throw new Error('Pi exchange busy')
    busy = true
    try {
      const packet = project(ctx, used, guidance)
      const id = packet.id, allowed = new Set(packet.tools.map(t => t.name))
      // The same rules at staging and at acceptance. A check records nothing.
      const check = (response: BridgeResponse, commit: boolean) => {
        if (response?.id !== id) throw new Error('Mismatched Pi reply')
        return validate(response.reply, allowed, used, commit)
      }
      const response = await exchange(packet, signal, { check: r => { check(r, false) } })
      let reply: Reply
      try {
        signal?.throwIfAborted()
        reply = check(response, true)
      } catch (error) {
        response?.settle?.(false)
        throw error
      }
      // Confirm the acceptance before the SDK can act on the reply or a note leaves.
      response.settle?.(true)
      // Only accept a separate public note with a validated tool turn. The
      // host binds the recipient, room and attempt. No peer-supplied routing.
      if (onProgress && typeof reply !== 'string' && typeof response.progress === 'string') {
        const note = response.progress.trim()
        if (note && note.length <= 500 && !/^[{\[]|[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(note))
          onProgress(note, {kind:'report'})
      }
      return reply
    } finally { busy = false }
  }
  // Reject promptly, but keep the slot until even a non-cooperative exchange settles.
  return async (ctx: TranscriptContext, signal?: AbortSignal): Promise<Reply> => {
    if (!signal) return request(ctx)
    signal.throwIfAborted()
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([request(ctx, signal), cancelled.promise]) }
    finally { signal.removeEventListener('abort', abort) }
  }
}

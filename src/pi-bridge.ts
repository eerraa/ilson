// One bridge per task. Pi owns the loop; the host supplies the exchange.
import { randomUUID } from 'node:crypto'
import { getCurrentSystemMessage, type ToolCall, type TranscriptContext } from '@earendil-works/pi-ai'

type Message = { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean }
type Packet = {
  id: string
  tools: readonly { name: string, description: string, parameters: unknown }[]
  instructions: string[]
  messages: readonly Message[]
}
type Reply = string | readonly ToolCall[]
export type Exchange = (packet: Packet, signal?: AbortSignal) => Promise<{ id: string, reply: Reply }>
export const grantInstruction = 'Use only the assigned tools within the current grant.'

function publicCall({ id, name, arguments: args }: ToolCall): ToolCall {
  return { type: 'toolCall', id, name, arguments: structuredClone(args) }
}

function project(ctx: TranscriptContext, used: Set<string>): Packet {
  const system = getCurrentSystemMessage(ctx.messages)
  const tools = (system?.toolsAdded ?? []).map(({ name, description, parameters }) =>
    ({ name, description, parameters: structuredClone(parameters) }))
  const sections = system?.sections
  const instructions = [sections?.tools, sections?.rules].filter((s): s is string => typeof s === 'string' && !!s.trim())
  const grant = grantInstruction
  for (const key of ['preamble', 'addendum']) {
    const text = sections?.[key]?.trim()
    const open = '<' + key + '>', close = '</' + key + '>'
    if (text === grant || (text?.startsWith(open) && text.endsWith(close) && text.slice(open.length, -close.length).trim() === grant)) {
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

function validate(reply: Reply, allowed: Set<string>, used: Set<string>): Reply {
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
  for (const id of ids) used.add(id)
  return calls
}

export function createPiBridge(exchange: Exchange, priorCalls: Iterable<string> = []) {
  const used = new Set(priorCalls)
  let busy = false
  async function request(ctx: TranscriptContext, signal?: AbortSignal): Promise<Reply> {
    if (busy) throw new Error('Pi exchange busy')
    busy = true
    try {
      const packet = project(ctx, used)
      const id = packet.id, allowed = new Set(packet.tools.map(t => t.name))
      const response = await exchange(packet, signal)
      signal?.throwIfAborted()
      if (response?.id !== id) throw new Error('Mismatched Pi reply')
      return validate(response.reply, allowed, used)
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

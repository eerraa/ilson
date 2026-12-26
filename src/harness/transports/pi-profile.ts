// Trusted, Ilson-side projection of the turn files src/pi-task.ts publishes for
// an isolated Pi SDK session. Pure: no network, files or clock. The first turn
// carries the fixed host guidance and tool definitions once. Later turns are
// accepted only from the same exchange: next step, previous id as base and a
// keep within the messages already held. Messages and tool results are copied
// as data and never become guidance. A rejected packet leaves the state as is.
import { createHash } from 'node:crypto'

export type ProfilePart = { kind: 'guidance' | 'tools' | 'context', text: string }
export type ProfileTurn = {
  model: string
  effort: string
  version: string
  parts: ProfilePart[]
  id: string
  step: number
  base?: string
  keep: number
  messages: unknown[]
  changed: boolean
}

// Same text as grantInstruction in src/harness/pi-bridge.ts, kept local so this module
// loads without the guidance files. The tests pin both to the same value.
const grant = 'Use only the assigned tools within the current grant.'
const partBytes = 16384
const maxParts = 8
const totalBytes = 40000
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const wordPattern = /^[a-z][a-z0-9-]{0,31}$/
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const toolPattern = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const packetKeys = new Set(['step', 'id', 'base', 'keep', 'requestedProfile', 'requestedModel', 'requestedPolicy',
  'instructions', 'tools', 'messages', 'images', 'closed', 'status'])

function reject(reason: string): never {
  throw new Error('Invalid Pi turn: ' + reason)
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    reject(what)
  return value as Record<string, unknown>
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.isWellFormed()) reject(what)
  return value
}

// Plain JSON data only: well-formed strings, finite numbers, bounded depth.
function json(value: unknown, what: string, depth = 0): void {
  if (depth > 64) reject(what)
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') { if (!Number.isFinite(value)) reject(what); return }
  if (typeof value === 'string') { text(value, what); return }
  if (Array.isArray(value)) { for (const item of value) json(item, what, depth + 1); return }
  for (const [key, item] of Object.entries(record(value, what))) {
    text(key, what)
    json(item, what, depth + 1)
  }
}

function count(value: unknown, what: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 0) reject(what)
  return value as number
}

// Split at code point boundaries, preferably after a line break, so every piece
// is well-formed on its own and the pieces join back to the original text.
function split(value: string): string[] {
  const pieces: string[] = []
  let rest = value
  while (bytes(rest) > partBytes) {
    let end = 0, used = 0, line = 0
    for (const char of rest) {
      const size = bytes(char)
      if (used + size > partBytes) break
      used += size
      end += char.length
      if (char === '\n') line = end
    }
    const cut = line && bytes(rest.slice(0, line)) > partBytes / 2 ? line : end
    pieces.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) pieces.push(rest)
  return pieces
}

type Tool = { name: string, description: string, parameters: Record<string, unknown> }

function readTools(value: unknown): Tool[] {
  if (!Array.isArray(value) || !value.length) reject('tools')
  const names = new Set<string>()
  return value.map(item => {
    const tool = record(item, 'tool')
    if (Object.keys(tool).some(key => !['name', 'description', 'parameters'].includes(key))) reject('tool fields')
    const name = text(tool.name, 'tool name')
    if (!toolPattern.test(name) || names.has(name)) reject('tool name')
    names.add(name)
    const description = text(tool.description, 'tool description')
    const parameters = record(tool.parameters, 'tool parameters')
    json(parameters, 'tool parameters')
    return { name, description, parameters }
  })
}

// Host guidance is only the text pi-bridge forwards right after the exact grant
// line, as the last instruction. Everything else stays tools or context.
function compose(instructionsValue: unknown, toolsValue: unknown): ProfilePart[] {
  if (!Array.isArray(instructionsValue) || !instructionsValue.length) reject('instructions')
  const instructions = instructionsValue.map(item => {
    const value = text(item, 'instruction')
    if (!value.trim()) reject('empty instruction')
    return value
  })
  const tools = readTools(toolsValue)
  const at = instructions.indexOf(grant)
  if (at !== instructions.lastIndexOf(grant)) reject('repeated grant')
  const guide = at >= 0 && at === instructions.length - 2 ? instructions.length - 1 : -1
  const guidance: ProfilePart[] = [], listed: ProfilePart[] = [], context: ProfilePart[] = []
  instructions.forEach((value, index) => {
    if (index === guide) {
      if (bytes(value) > partBytes) reject('guidance exceeds one part')
      guidance.push({ kind: 'guidance', text: value })
    } else if (value.startsWith('<tools>')) {
      for (const piece of split(value)) listed.push({ kind: 'tools', text: piece })
    } else {
      for (const piece of split(value)) context.push({ kind: 'context', text: piece })
    }
  })
  // One complete definition per line, so a split between lines stays parseable.
  const definitions = tools.map(({ name, description, parameters }) => JSON.stringify({ name, description, parameters })).join('\n')
  for (const piece of split(definitions)) listed.push({ kind: 'tools', text: piece })
  const parts = [...guidance, ...listed, ...context]
  if (parts.length > maxParts) reject('too many parts')
  if (parts.reduce((sum, part) => sum + bytes(part.text), 0) > totalBytes) reject('parts too large')
  return parts
}

function versionOf(model: string, effort: string, parts: readonly ProfilePart[]) {
  return createHash('sha256').update(JSON.stringify([model, effort, parts.map(p => [p.kind, p.text])])).digest('hex')
}

function readMessages(value: unknown): unknown[] {
  if (!Array.isArray(value)) reject('messages')
  json(value, 'messages')
  const calls = new Set<string>()
  for (const item of value) {
    const message = record(item, 'message')
    const role = message.role
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') reject('message role')
    if (role === 'toolResult') {
      text(message.toolCallId, 'tool result id')
      text(message.toolName, 'tool result name')
      if (typeof message.isError !== 'boolean') reject('tool result status')
    }
    if (typeof message.content === 'string' && role !== 'toolResult') continue
    if (!Array.isArray(message.content)) reject('message content')
    for (const entry of message.content) {
      const part = record(entry, 'message part')
      if (part.type === 'text') { text(part.text, 'message text'); continue }
      if (part.type === 'toolCall' && role === 'assistant') {
        const id = text(part.id, 'tool call id')
        if (!id.trim() || calls.has(id)) reject('tool call id')
        calls.add(id)
        text(part.name, 'tool call name')
        record(part.arguments, 'tool call arguments')
        continue
      }
      reject(part.type === 'image' ? 'images are not supported' : 'message part')
    }
  }
  return structuredClone(value)
}

type State = { model: string, effort: string, step: number, id: string, held: number, ids: Set<string>,
  parts: ProfilePart[], version: string }

export function createPiProfile() {
  let state: State | undefined

  function project(packetValue: unknown): ProfileTurn {
    let input = packetValue
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { reject('JSON') }
    }
    const packet = record(input, 'packet')
    if (Object.keys(packet).some(key => !packetKeys.has(key))) reject('unknown field')
    if (packet.closed !== undefined || packet.status !== undefined) reject('closed exchange')
    if (packet.images !== undefined && (!Array.isArray(packet.images) || packet.images.length)) reject('images are not supported')
    const step = count(packet.step, 'step'), keep = count(packet.keep, 'keep')
    const id = text(packet.id, 'id')
    if (!idPattern.test(id)) reject('id')
    const requested = text(packet.requestedModel, 'model')
    const model = requested.replace(/^openai\//, '')
    if (!modelPattern.test(requested) || !model) reject('model')
    const effort = text(packet.requestedProfile, 'effort')
    if (!wordPattern.test(effort)) reject('effort')
    const hasInstructions = packet.instructions !== undefined, hasTools = packet.tools !== undefined
    if (hasInstructions !== hasTools) reject('headers must come together')
    const base = packet.base === undefined ? undefined : text(packet.base, 'base')

    let parts: ProfilePart[], version: string, changed: boolean, held: number
    if (!state) {
      if (step !== 0 || keep !== 0 || base !== undefined) reject('first turn')
      if (!hasInstructions) reject('first turn needs instructions and tools')
      if (packet.requestedPolicy !== undefined) {
        const policy = record(packet.requestedPolicy, 'policy')
        const keys = Object.keys(policy).sort().join()
        if (keys !== 'delegation,persistence,reasoning' || policy.reasoning !== effort ||
            ![policy.persistence, policy.delegation].every(v => typeof v === 'string' && wordPattern.test(v)))
          reject('policy')
      }
      parts = compose(packet.instructions, packet.tools)
      version = versionOf(model, effort, parts)
      changed = true
      held = 0
    } else {
      if (step !== state.step + 1 || base !== state.id) reject('not the next turn of this exchange')
      if (state.ids.has(id)) reject('repeated id')
      if (keep > state.held) reject('keep exceeds held messages')
      if (model !== state.model || effort !== state.effort) reject('model or effort changed')
      if (packet.requestedPolicy !== undefined) reject('policy after the first turn')
      parts = state.parts
      version = state.version
      changed = false
      if (hasInstructions) {
        const next = compose(packet.instructions, packet.tools)
        const nextVersion = versionOf(model, effort, next)
        if (nextVersion !== version) {
          parts = next
          version = nextVersion
          changed = true
        }
      }
      held = keep
    }
    if (!state && !Array.isArray(packet.messages)) reject('messages')
    const messages = readMessages(packet.messages)
    if (!state && !messages.length) reject('first turn needs a message')
    // Commit only after every check passed.
    const ids = new Set(state?.ids)
    ids.add(id)
    state = { model, effort, step, id, held: held + messages.length, ids, parts, version }
    return {
      model, effort, version,
      parts: parts.map(({ kind, text }) => ({ kind, text })),
      id, step, ...(base !== undefined && { base }), keep, messages, changed,
    }
  }

  return { project }
}

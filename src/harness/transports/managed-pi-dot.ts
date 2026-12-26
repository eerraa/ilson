// Automatic dot transport: one Node IPC channel between the pinned Madang PC host
// and this managed Pi SDK session. A model reply goes through three local steps:
// stage (check and hold, nothing runs), release (the host settled it with the
// server; recheck and hand it to the bridge) and applied (the bridge accepted it).
// No tool runs and no progress leaves before release. Any doubt ends the session;
// nothing is repaired, replayed or retried here.
import { createHash, randomBytes } from 'node:crypto'
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { z } from 'zod'
import { digest } from '../managed-records.ts'
import type { BridgePacket, BridgeResponse, Exchange } from '../pi-bridge.ts'
import { createPiProfile } from './pi-profile.ts'
import { turnAssembler } from './pi-turns.ts'

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const idText = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const packetText = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const hex = /^[0-9a-f]{64}$/
const maxBytes = 1048576
const maxCalls = 4

function safePath(path: string) {
  if (!path.isWellFormed() || /[\\:\u0000-\u001f\u007f]/u.test(path) || path.startsWith('/')) return false
  return path.split('/').every(part => part && part !== '.' && part !== '..')
}
export const dotFile = z.strictObject({
  path: z.string().min(1).max(1024).refine(safePath),
  bytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256: z.string().regex(hex),
})
export const dotInput = z.strictObject({
  v: z.literal(1), conn: z.string().regex(idText), peerRef: z.string().regex(idText),
  files: z.array(dotFile).min(1).max(4096),
}).refine(d => new Set(d.files.map(f => f.path.toLowerCase())).size === d.files.length)
export type DotInput = z.infer<typeof dotInput>
export type DotFile = z.infer<typeof dotFile>

export type DotReads = {
  guard(): void
  prepare(calls: Array<{ toolCallId: string, name: string, arguments: Record<string, unknown>, answerBytes: number }>,
    action: 'execute' | 'not_executed'): void
  release(): void
  discard(): void
  rpc(method: string, params: object, signal?: AbortSignal, toolCallId?: string): Promise<unknown>
  close(): void
}

export type DotChannel = {
  send(message: object): void
  onMessage(listener: (message: unknown) => void): () => void
  // A disconnect or a failed send. Called at most once per listener.
  onClose(listener: () => void): () => void
  close?(): void
}

// Thrown only when Ilson ended the session itself and confirmed that no released
// reply or tool call was left in flight and that its local cleanup finished.
export class DotStopped extends Error {
  readonly reasonCode: string
  constructor(reasonCode: string) {
    super(reasonCode)
    this.reasonCode = reasonCode
  }
}

// The managed session opened but its setup failed before any turn left, and Ilson
// recorded that stop and closed the session row. The original error is the cause.
export class DotSetupStopped extends Error {
  constructor(cause: unknown) { super('dot_setup_stopped', { cause }) }
}

// The child end of the channel the Madang host opened with stdio 'ipc' and JSON serialization.
export function processChannel(proc: NodeJS.Process = process): DotChannel {
  if (typeof proc.send !== 'function' || !proc.connected) throw new Error('Missing IPC channel')
  const closers = new Set<() => void>()
  let down = false
  const lost = () => {
    if (down) return
    down = true
    for (const listener of closers) try { listener() } catch { /* each listener ends the session itself */ }
  }
  proc.once('disconnect', lost)
  return {
    send(message) {
      if (down || !proc.connected) throw new Error('channel_closed')
      // The callback reports a failed write. Success is never proof of receipt.
      proc.send!(message, undefined, {}, error => { if (error) lost() })
    },
    onMessage(listener) {
      proc.on('message', listener)
      return () => { proc.off('message', listener) }
    },
    onClose(listener) {
      closers.add(listener)
      return () => { closers.delete(listener) }
    },
    close() {
      proc.off('disconnect', lost)
      down = true
      if (proc.connected) proc.disconnect()
    },
  }
}

class ProtocolError extends Error {}
const violation = (code = 'protocol_violation'): never => { throw new ProtocolError(code) }

// Plain JSON only: well-formed strings, finite numbers, bounded depth.
export function plainJson(value: unknown, depth = 0): void {
  if (depth > 64) violation()
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') { if (!Number.isFinite(value)) violation(); return }
  if (typeof value === 'string') { if (!value.isWellFormed()) violation(); return }
  if (Array.isArray(value)) { for (const item of value) plainJson(item, depth + 1); return }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) violation()
  for (const [key, item] of Object.entries(value as object)) {
    if (!key.isWellFormed()) violation()
    plainJson(item, depth + 1)
  }
}

// JSON.parse keeps the last of two equal keys. Refuse such text instead.
export function strictJson(text: string): unknown {
  const value = JSON.parse(text)
  const objects: (Set<string> | null)[] = []
  let key = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const top = objects.at(-1)
      if (top && key) {
        const name = JSON.parse(text.slice(i, j + 1)) as string
        if (top.has(name)) throw new Error('Duplicate key')
        top.add(name)
        key = false
      }
      i = j
    } else if (c === '{') { objects.push(new Set()); key = true }
    else if (c === '[') objects.push(null)
    else if (c === '}' || c === ']') objects.pop()
    else if (c === ',') key = !!objects.at(-1)
  }
  plainJson(value)
  return value
}

export const internalToolId = (attemptId: string, step: number, index: number) =>
  sha256(JSON.stringify([attemptId, step, index]))

const common = ['v', 'type', 'conn', 'runId', 'attemptId', 'step', 'packetId', 'slotId']
const inbound: Record<string, string[]> = {
  stage: ['resultId', 'resultHash', 'reply', 'readCaps', 'action', 'callDeadlineAt', 'finalOnly', 'callsLeft'],
  release: ['resultId', 'resultHash', 'readCapsHash', 'action', 'finalOnly', 'callsLeft'],
  cancel: ['reasonCode'],
}
type Action = 'execute' | 'not_executed' | 'text'
type Envelope = Record<string, unknown> & { type: string, step: number, packetId: string, slotId: string }
const settled = ['resultId', 'resultHash', 'readCapsHash', 'action', 'finalOnly', 'callsLeft'] as const

const outer = z.strictObject({
  id: z.string(), acceptedModel: z.string(), acceptedProfile: z.string(),
  progress: z.string().optional(),
  reply: z.union([z.string(), z.array(z.strictObject({
    type: z.literal('toolCall'), id: z.string().min(1).max(128), name: z.string().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()),
  })).min(1).max(maxCalls)]),
})
const stageFields = z.strictObject({
  resultId: z.string().regex(idText), resultHash: z.string().regex(hex), reply: z.string().min(1),
  readCaps: z.array(z.strictObject({ toolCallId: z.string().regex(hex), answerBytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER) })).max(maxCalls),
  action: z.enum(['execute', 'not_executed', 'text']), callDeadlineAt: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  finalOnly: z.boolean(), callsLeft: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
})
const readCodes = new Set(['read_caps_unfit', 'permission_denied', 'invalid_call'])

type Held = {
  resultId: string, resultHash: string, readCapsHash: string, action: Action, finalOnly: boolean, callsLeft: number,
  callDeadlineAt: number, response: BridgeResponse,
}
type Slot = {
  slotId: string, step: number, packetId: string, state: 'waiting' | 'staged' | 'releasing',
  // The held reply went to the bridge. From here its effect is unknown until applied.
  handed?: boolean
  check(response: BridgeResponse): void
  resolve(value: BridgeResponse & { settle(accepted: boolean): void }): void
  reject(error: Error): void
  held?: Held
  timer?: ReturnType<typeof setTimeout>
}

export type DotTransportOptions = {
  channel: DotChannel
  conn: string
  runId: string
  attemptId: string
  modelId: string
  effort: string
  // The SDK's own tool definitions, for the same argument checks it runs.
  tools: readonly ToolDefinition[]
  reads: Pick<DotReads, 'guard' | 'prepare' | 'release' | 'discard'>
  // Throws when the grant, binding or task deadline no longer allows work.
  guard(): void
  deadline: number
  // Ends the SDK run. Called at most once.
  stop(reasonCode: string): void
  stallMs?: number
  now?: () => number
}

export function createDotTransport(o: DotTransportOptions) {
  const now = o.now ?? Date.now
  const stallMs = o.stallMs ?? 60000
  const binding = { conn: o.conn, runId: o.runId, attemptId: o.attemptId }
  const profile = createPiProfile()
  const turns = turnAssembler({ requestedProfile: o.effort, requestedModel: o.modelId })
  const closedSlots = new Map<string, { applied?: Held }>()
  const tools = new Map(o.tools.map(t => [t.name, t]))
  let slot: Slot | undefined
  let ended: string | undefined
  let closedSent = false
  let limit = { finalOnly: false, callsLeft: Number.MAX_SAFE_INTEGER }
  let position: { step: number, packetId: string } | undefined
  let lastApplied = -1
  let active = 0
  // Calls of an applied batch that have not finished yet.
  let owed = 0
  let clean = false
  let stall: ReturnType<typeof setTimeout> | undefined

  function arm() {
    clearTimeout(stall)
    stall = undefined
    if (ended || slot || active) return
    stall = setTimeout(() => fail('sdk_idle_timeout'), stallMs)
    stall.unref?.()
  }

  function send(message: Record<string, unknown>) {
    const full = { v: 1, ...message }
    plainJson(full)
    if (Buffer.byteLength(JSON.stringify(full), 'utf8') > maxBytes) violation('too_large')
    o.channel.send(full)
  }
  function slotFields(s: Slot) {
    return { conn: o.conn, runId: o.runId, attemptId: o.attemptId, step: s.step, packetId: s.packetId, slotId: s.slotId }
  }
  function trySend(message: Record<string, unknown>) {
    try { send(message) } catch { /* the session is ending anyway */ }
  }

  function fail(code: string) {
    if (ended) return
    ended = code
    clean = !active && !owed && !slot?.handed
    clearTimeout(stall)
    const s = slot
    slot = undefined
    if (s) {
      clearTimeout(s.timer)
      closedSlots.set(s.slotId, {})
      if (s.state !== 'waiting') try { o.reads.discard() } catch { /* already ending */ }
      s.reject(new Error(code))
    }
    try { o.stop(code) } catch { /* the caller's abort is best effort */ }
  }

  function onMessage(raw: unknown) {
    if (ended) return
    try {
      const m = envelope(raw)
      if (m.type === 'stage') onStage(m)
      else if (m.type === 'release') onRelease(m)
      else onCancel(m)
    } catch (error) {
      fail(error instanceof ProtocolError ? error.message : 'protocol_violation')
    }
  }

  function envelope(raw: unknown): Envelope {
    plainJson(raw)
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > maxBytes) violation('too_large')
    const m = raw as Record<string, unknown>
    const extra = typeof m.type === 'string' && Object.hasOwn(inbound, m.type) ? inbound[m.type]! : violation()
    const keys = Object.keys(m).sort().join()
    if (keys !== [...common, ...extra].sort().join() || m.v !== 1) violation()
    if (m.conn !== binding.conn || m.runId !== binding.runId || m.attemptId !== binding.attemptId) violation()
    if (!Number.isSafeInteger(m.step) || (m.step as number) < 0 || typeof m.packetId !== 'string' ||
        !packetText.test(m.packetId) || typeof m.slotId !== 'string' || !/^s_[0-9a-f]{32}$/.test(m.slotId)) violation()
    return m as Envelope
  }

  function current(m: Envelope) {
    return !!slot && m.slotId === slot.slotId && m.step === slot.step && m.packetId === slot.packetId
  }

  function onStage(m: Envelope) {
    if (!slot || !current(m) || slot.state !== 'waiting') violation()
    const s = slot!
    const fields = stageFields.safeParse(Object.fromEntries(inbound.stage!.map(k => [k, m[k]])))
    const reject = (reasonCode: string): never => {
      trySend({ type: 'stageRejected', ...slotFields(s),
        resultId: typeof m.resultId === 'string' && idText.test(m.resultId) ? m.resultId : 'invalid',
        resultHash: typeof m.resultHash === 'string' && hex.test(m.resultHash) ? m.resultHash : '0'.repeat(64), reasonCode })
      throw new ProtocolError(reasonCode)
    }
    if (!fields.success) reject('invalid_stage')
    const stage = fields.data!
    if (sha256(stage.reply) !== stage.resultHash) reject('reply_mismatch')
    let parsed
    try { parsed = outer.parse(strictJson(stage.reply)) } catch { reject('invalid_reply') }
    const done = parsed!
    if (done.id !== s.packetId) reject('reply_mismatch')
    if (done.acceptedModel !== o.modelId || done.acceptedProfile !== o.effort) reject('model_mismatch')
    if (stage.callsLeft === 0 && !stage.finalOnly) reject('invalid_stage')
    if (now() >= Math.min(stage.callDeadlineAt, o.deadline)) reject('deadline_reached')
    const text = typeof done.reply === 'string'
    if (text ? stage.action !== 'text' || stage.readCaps.length : stage.action === 'text') reject('invalid_stage')
    if (text && done.progress !== undefined) reject('invalid_reply')
    if (!text && stage.finalOnly) reject('final_only_violation')
    if (stage.action === 'not_executed' && stage.readCaps.length) reject('invalid_stage')
    // Internal IDs for the SDK and the history. The model's short IDs stay here.
    const calls: ToolCall[] = text ? [] : (done.reply as Exclude<typeof done.reply, string>).map((call, index) =>
      ({ type: 'toolCall', id: internalToolId(o.attemptId, s.step, index), name: call.name,
        arguments: structuredClone(call.arguments) as ToolCall['arguments'] }))
    if (!text && new Set((done.reply as { id: string }[]).map(c => c.id)).size !== calls.length) reject('invalid_call')
    const response: BridgeResponse = { id: done.id, reply: text ? done.reply as string : calls,
      ...(done.progress !== undefined && { progress: done.progress }) }
    try { s.check(response) } catch { reject('invalid_call') }
    if (stage.action === 'execute' && (stage.readCaps.length !== calls.length ||
        stage.readCaps.some((cap, i) => cap.toolCallId !== calls[i]!.id))) reject('invalid_stage')
    // The whole batch, on copies, with the SDK's own validator. One failure rejects all.
    const prepared = []
    for (const [i, call] of calls.entries()) {
      const tool = tools.get(call.name)
      let args: Record<string, unknown>
      try {
        if (!tool) throw new Error()
        args = validateToolArguments(tool as never, structuredClone(call)) as Record<string, unknown>
        plainJson(args)
      } catch { reject('invalid_call') }
      prepared.push({ toolCallId: call.id, name: call.name, arguments: args!,
        answerBytes: stage.action === 'execute' ? stage.readCaps[i]!.answerBytes : 0 })
    }
    try { o.guard() } catch { reject('authority_lost') }
    if (!text) {
      try {
        o.reads.guard()
        o.reads.prepare(prepared, stage.action as 'execute' | 'not_executed')
      } catch (error) {
        try { o.reads.discard() } catch { /* nothing held yet */ }
        const code = error instanceof Error && readCodes.has(error.message) ? error.message : 'permission_denied'
        reject(code)
      }
    }
    const readCapsHash = digest(stage.readCaps)
    s.held = Object.freeze({ resultId: stage.resultId, resultHash: stage.resultHash, readCapsHash, action: stage.action,
      finalOnly: stage.finalOnly, callsLeft: stage.callsLeft, callDeadlineAt: stage.callDeadlineAt,
      response: Object.freeze(response) })
    s.state = 'staged'
    const wait = Math.max(0, Math.min(stage.callDeadlineAt, o.deadline) - now())
    s.timer = setTimeout(() => { if (slot === s && s.state === 'staged') fail('stage_timeout') }, Math.min(wait, 2147483647))
    s.timer.unref?.()
    send({ type: 'staged', ...slotFields(s), resultId: stage.resultId, resultHash: stage.resultHash, readCapsHash,
      finalOnly: stage.finalOnly, callsLeft: stage.callsLeft })
  }

  const same = (held: Held, m: Envelope) => settled.every(k => m[k] === held[k])

  function onRelease(m: Envelope) {
    const prior = closedSlots.get(m.slotId)
    if (prior) {
      // Only an identical repeat of an applied release is harmless.
      if (prior.applied && same(prior.applied, m)) return
      violation()
    }
    if (!slot || !current(m) || slot.state !== 'staged' || !same(slot.held!, m)) violation()
    const s = slot!, held = s.held!
    s.state = 'releasing'
    clearTimeout(s.timer)
    const refuse = (reasonCode: string): never => {
      trySend({ type: 'refused', ...slotFields(s), ...Object.fromEntries(settled.map(k => [k, held[k]])), reasonCode })
      throw new ProtocolError(reasonCode)
    }
    if (now() >= Math.min(held.callDeadlineAt, o.deadline)) refuse('deadline_reached')
    try { o.guard() } catch { refuse('authority_lost') }
    // A not_executed batch is armed too: each call then returns the fixed budget error without running.
    if (held.action !== 'text') {
      try {
        o.reads.guard()
        o.reads.release()
      } catch { refuse('permission_denied') }
    }
    let once = false
    s.handed = true
    s.resolve({ ...held.response, settle(accepted: boolean) {
      if (once) return
      once = true
      if (!accepted || ended || slot !== s) {
        // The bridge dropped the reply unused, so it took no effect.
        s.handed = false
        if (!ended) {
          trySend({ type: 'refused', ...slotFields(s), ...Object.fromEntries(settled.map(k => [k, held[k]])),
            reasonCode: 'invalid_reply' })
          fail('aborted')
        }
        throw new Error(ended ?? 'aborted')
      }
      // Applied is sent before any tool of this reply runs and before the next turn.
      try { send({ type: 'applied', ...slotFields(s), ...Object.fromEntries(settled.map(k => [k, held[k]])) }) }
      catch (error) {
        fail('channel_closed')
        throw error
      }
      closedSlots.set(s.slotId, { applied: held })
      owed = Array.isArray(held.response.reply) ? held.response.reply.length : 0
      slot = undefined
      lastApplied = s.step
      position = { step: s.step, packetId: s.packetId }
      limit = { finalOnly: held.finalOnly, callsLeft: held.callsLeft }
      arm()
    } })
  }

  function onCancel(m: Envelope) {
    if (closedSlots.has(m.slotId)) return
    if (!slot || !current(m) || typeof m.reasonCode !== 'string' || !/^[a-z_]{1,64}$/.test(m.reasonCode)) violation()
    fail('cancelled')
  }

  const offMessage = o.channel.onMessage(onMessage)
  const offClose = o.channel.onClose(() => fail('channel_closed'))
  arm()

  const exchange: Exchange = (packet: BridgePacket, signal, hooks) => {
    if (ended) return Promise.reject(new Error(ended))
    if (slot) {
      fail('concurrent_turn')
      return Promise.reject(new Error('concurrent_turn'))
    }
    if (limit.finalOnly || limit.callsLeft === 0) {
      fail('final_invalid')
      return Promise.reject(new Error('final_invalid'))
    }
    if (!hooks) return Promise.reject(new Error('Two-phase bridge required'))
    const stop = (code: string) => {
      fail(code)
      return Promise.reject(new Error(code))
    }
    try { o.guard() } catch { return stop('authority_lost') }
    const turn = turns.build(packet)
    let projected
    try { projected = profile.project(turn.fields(turn.messages)) } catch { return stop('profile_rejected') }
    try {
      const s: Omit<Slot, 'resolve' | 'reject'> = { slotId: 's_' + randomBytes(16).toString('hex'), step: turn.step,
        packetId: packet.id, state: 'waiting', check: hooks.check }
      if (projected.step !== s.step || projected.id !== s.packetId || !packetText.test(s.packetId)) violation()
      const p = Promise.withResolvers<BridgeResponse & { settle(accepted: boolean): void }>()
      p.promise.catch(() => {})
      slot = { ...s, resolve: p.resolve, reject: p.reject }
      // The SDK asks for the next turn only after every call of the last batch returned.
      owed = 0
      clearTimeout(stall)
      send({ type: 'turn', ...slotFields(slot), packet: { ...projected, requestedModel: o.modelId } })
      turn.commit()
      const abort = () => fail('aborted')
      signal?.addEventListener('abort', abort, { once: true })
      return p.promise.finally(() => signal?.removeEventListener('abort', abort))
    } catch (error) {
      return stop(error instanceof ProtocolError ? error.message : 'channel_closed')
    }
  }

  return {
    exchange,
    // Run one tool execution. The stall watchdog waits while any runs.
    async track<T>(run: () => Promise<T>): Promise<T> {
      active++
      clearTimeout(stall)
      try { return await run() } finally {
        active--
        owed = Math.max(0, owed - 1)
        arm()
      }
    },
    continuable: () => !ended && !limit.finalOnly && limit.callsLeft > 0,
    // No released reply or tool call was in flight when the session ended or now.
    clean: () => ended ? clean : !active && !owed && !slot?.handed,
    position: () => position,
    ended: () => ended,
    pending: () => !!slot,
    // Detach once: discard a held reply and stop listening. Nothing is sent.
    close(reasonCode: string) {
      if (!ended) ended = reasonCode
      clearTimeout(stall)
      if (slot) {
        const s = slot
        slot = undefined
        clearTimeout(s.timer)
        if (s.state !== 'waiting') try { o.reads.discard() } catch { /* closing */ }
        s.reject(new Error(ended))
      }
      offMessage()
      offClose()
    },
    // After the local cleanup. Informational only, never proof of remote state.
    notify() {
      if (closedSent) return
      closedSent = true
      const reasonCode = ended && /^[a-z_]{1,64}$/.test(ended) ? ended : 'error'
      trySend({ type: 'closed', conn: o.conn, runId: o.runId, attemptId: o.attemptId, reasonCode, lastStep: lastApplied })
    },
  }
}
export type DotTransport = ReturnType<typeof createDotTransport>

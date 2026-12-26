import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createDotTransport, dotInput, internalToolId, strictJson, type DotChannel } from '../../src/managed-pi-dot.ts'
import { digest } from '../../src/harness/managed-records.ts'
import { ilsonTools } from '../../src/harness/pi-ilson.ts'
import { tools as listed } from '../../src/tools.ts'
import type { BridgeResponse } from '../../src/harness/pi-bridge.ts'

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const ids = { conn: 'c1', runId: 'r', attemptId: 'a' }
const model = 'openai/gpt-6.2-astra', effort = 'high'

async function sdkTools() {
  const names = ['pc_read', 'pc_glob', 'pc_grep'] as const
  return ilsonTools(async () => ({ tools: listed.filter(t => (names as readonly string[]).includes(t.name)) }), 'reader', names)
}

function fakeChannel() {
  const sent: any[] = []
  let listener: ((m: unknown) => void) | undefined
  let closer: (() => void) | undefined
  const channel: DotChannel = {
    send(m) { sent.push(structuredClone(m)) },
    onMessage(l) { listener = l; return () => { listener = undefined } },
    onClose(l) { closer = l; return () => { closer = undefined } },
    close() {},
  }
  return { channel, sent, deliver: (m: unknown) => listener?.(m), drop: () => closer?.() }
}

function fakeReads() {
  const log: string[] = []
  const prepared: any[] = []
  let fail: string | undefined
  return {
    log, prepared, failWith(code?: string) { fail = code },
    guard() { log.push('guard') },
    prepare(calls: any[], action: string) {
      log.push('prepare:' + action)
      if (fail) throw new Error(fail)
      prepared.push(...structuredClone(calls))
    },
    release() { log.push('release') },
    discard() { log.push('discard') },
  }
}

const packet = (id: string, messages: unknown[] = [{ role: 'user', content: 'Review the totals.' }]) => ({
  id, tools: listed.filter(t => t.name === 'pc_read').map(({ name, description }) => ({ name, description, parameters: {} })),
  instructions: ['Use only the assigned tools within the current grant.'], messages,
}) as any

async function open(options: Partial<Parameters<typeof createDotTransport>[0]> = {}) {
  const c = fakeChannel(), reads = fakeReads()
  const stops: string[] = []
  const transport = createDotTransport({ channel: c.channel, ...ids, modelId: model, effort, tools: await sdkTools(),
    reads, guard() {}, deadline: Date.now() + 60000, stop: code => { stops.push(code) }, stallMs: 5000, ...options })
  const checks: BridgeResponse[] = []
  const hooks = { check(r: BridgeResponse) { checks.push(r); if (r.id.startsWith('bad')) throw new Error('bad') } }
  function turn(id = 'p0', messages?: unknown[]) {
    const reply = transport.exchange(packet(id, messages), undefined, hooks)
    reply.catch(() => {})
    const message = c.sent.at(-1)
    return { reply, message }
  }
  function stageOf(message: any, done: object, extra: Record<string, unknown> = {}) {
    const text = JSON.stringify(done)
    const calls = Array.isArray((done as any).reply) ? (done as any).reply.length : 0
    const fields = { v: 1, type: 'stage', conn: 'c1', runId: 'r', attemptId: 'a', step: message.step, packetId: message.packetId,
      slotId: message.slotId, resultId: 'res' + message.step, resultHash: sha(text), reply: text,
      readCaps: Array.from({ length: calls }, (_, i) => ({ toolCallId: internalToolId('a', message.step, i), answerBytes: 4000 })),
      action: calls ? 'execute' : 'text', callDeadlineAt: Date.now() + 30000, finalOnly: false, callsLeft: 5, ...extra }
    return fields
  }
  function releaseOf(stage: any, staged: any) {
    return { v: 1, type: 'release', conn: 'c1', runId: 'r', attemptId: 'a', step: stage.step, packetId: stage.packetId,
      slotId: stage.slotId, resultId: stage.resultId, resultHash: stage.resultHash, readCapsHash: staged.readCapsHash,
      action: stage.action, finalOnly: stage.finalOnly, callsLeft: stage.callsLeft }
  }
  return { ...c, reads, stops, transport, turn, stageOf, releaseOf, checks }
}

const done = (id: string, reply: unknown, more = {}) => ({ id, acceptedModel: model, acceptedProfile: effort, reply, ...more })
const read = (id: string, args: object) => ({ type: 'toolCall', id, name: 'pc_read', arguments: args })

test('strict parsing refuses duplicate keys and invalid input shapes', () => {
  assert.deepEqual(strictJson('{"a":{"b":[1,{"c":2}]},"d":"x"}'), { a: { b: [1, { c: 2 }] }, d: 'x' })
  assert.throws(() => strictJson('{"a":1,"a":2}'))
  assert.throws(() => strictJson('{"a":{"b":1,"b":1}}'))
  assert.throws(() => strictJson('{"a":"\\ud800"}'))
  assert.doesNotThrow(() => strictJson('{"a":"a,\\"a\\":1"}'))
  assert.equal(internalToolId('a', 1, 0), sha(JSON.stringify(['a', 1, 0])))
  const file = { path: 'sample/a.txt', bytes: 3, sha256: 'a'.repeat(64) }
  assert(dotInput.safeParse({ v: 1, conn: 'c1', peerRef: 'p1', files: [file] }).success)
  for (const path of ['../x', '/x', 'a\\b', 'C:x', 'a//b', './a'])
    assert(!dotInput.safeParse({ v: 1, conn: 'c1', peerRef: 'p1', files: [{ ...file, path }] }).success, path)
  assert(!dotInput.safeParse({ v: 1, conn: 'c1', peerRef: 'p1', files: [file, { ...file, path: 'SAMPLE/A.txt' }] }).success)
})

test('stage holds a checked reply, release applies it once before the next turn', async () => {
  const t = await open()
  const first = t.turn()
  const m = first.message
  assert.equal(m.type, 'turn')
  assert.match(m.slotId, /^s_[0-9a-f]{32}$/)
  assert.equal(m.step, 0)
  assert.equal(m.packet.id, 'p0')
  assert.equal(m.packet.requestedModel, model)
  assert.equal(m.packet.model, 'gpt-6.2-astra')
  assert.equal(m.packet.parts[0].kind, 'tools')
  const stage = t.stageOf(m, done('p0', [read('x', { path: 'a.txt', offset: '5' }), read('y', { path: 'b.txt' })],
    { progress: 'Checking both files.' }))
  t.deliver(stage)
  const staged = t.sent.at(-1)
  assert.equal(staged.type, 'staged')
  assert.equal(staged.readCapsHash, digest(stage.readCaps))
  // The SDK's own coercion is applied to the prepared copy only.
  assert.deepEqual(t.reads.prepared.map(p => [p.toolCallId, p.arguments.offset, p.answerBytes]),
    [[internalToolId('a', 0, 0), 5, 4000], [internalToolId('a', 0, 1), undefined, 4000]])
  assert.deepEqual(t.reads.log, ['guard', 'prepare:execute'])
  let resolved = false
  void first.reply.then(() => { resolved = true })
  await delay(5)
  assert.equal(resolved, false)
  t.deliver(t.releaseOf(stage, staged))
  const reply = await first.reply
  assert.deepEqual(t.reads.log, ['guard', 'prepare:execute', 'guard', 'release'])
  assert.deepEqual((reply.reply as any[]).map(c => c.id), [internalToolId('a', 0, 0), internalToolId('a', 0, 1)])
  assert.equal((reply.reply as any[])[0].arguments.offset, '5')
  assert.equal(t.sent.length, 2)
  reply.settle!(true)
  const applied = t.sent.at(-1)
  assert.equal(applied.type, 'applied')
  assert.deepEqual([applied.resultId, applied.readCapsHash, applied.action, applied.callsLeft],
    [stage.resultId, staged.readCapsHash, 'execute', 5])
  assert.deepEqual(t.transport.position(), { step: 0, packetId: 'p0' })
  // An identical repeat is ignored; it never touches the next slot.
  t.deliver(t.releaseOf(stage, staged))
  const second = t.turn('p1', [{ role: 'user', content: 'Review the totals.' }, { role: 'assistant', content: 'next' }])
  assert.equal(second.message.step, 1)
  assert.equal(second.message.packet.base, 'p0')
  assert.equal(second.message.packet.keep, 1)
  assert.equal(t.transport.ended(), undefined)
  // A variant release of the closed slot ends the session.
  t.deliver({ ...t.releaseOf(stage, staged), callsLeft: 4 })
  assert.equal(t.transport.ended(), 'protocol_violation')
  await assert.rejects(second.reply, /protocol_violation/)
  assert.deepEqual(t.stops, ['protocol_violation'])
})

test('one bad call rejects the whole batch before preparing reads', async () => {
  for (const [args, code] of [[{ offset: 'abc', path: 'a.txt' }, 'invalid_call'], [{}, 'invalid_call']] as const) {
    const t = await open()
    const { message, reply } = t.turn()
    t.deliver(t.stageOf(message, done('p0', [read('x', { path: 'ok.txt' }), read('y', args)])))
    const rejected = t.sent.at(-1)
    assert.equal(rejected.type, 'stageRejected')
    assert.equal(rejected.reasonCode, code)
    assert.deepEqual(t.reads.log, [])
    await assert.rejects(reply, new RegExp(code))
  }
})

test('read caps, final-only, model, hash, duplicate keys and deadline are refused without staging', async () => {
  const cases: [string, (t: Awaited<ReturnType<typeof open>>, m: any) => object][] = [
    ['read_caps_unfit', (t, m) => { t.reads.failWith('read_caps_unfit'); return t.stageOf(m, done('p0', [read('x', { path: 'a' })])) }],
    ['permission_denied', (t, m) => { t.reads.failWith('permission_denied'); return t.stageOf(m, done('p0', [read('x', { path: 'a' })])) }],
    ['final_only_violation', (t, m) => t.stageOf(m, done('p0', [read('x', { path: 'a' })]), { finalOnly: true, callsLeft: 0 })],
    ['model_mismatch', (t, m) => t.stageOf(m, { ...done('p0', 'x'), acceptedProfile: 'medium' })],
    ['reply_mismatch', (t, m) => ({ ...t.stageOf(m, done('p0', 'x')), resultHash: 'f'.repeat(64) })],
    ['reply_mismatch', (t, m) => t.stageOf(m, done('other', 'x'))],
    ['invalid_stage', (t, m) => t.stageOf(m, done('p0', 'x'), { callsLeft: 0 })],
    ['invalid_stage', (t, m) => t.stageOf(m, done('p0', [read('x', { path: 'a' })]), { action: 'text' })],
    ['invalid_reply', (t, m) => t.stageOf(m, done('p0', 'x', { progress: 'not on a final' }))],
    ['invalid_call', (t, m) => t.stageOf(m, done('p0', [read('x', { path: 'a' }), read('x', { path: 'b' })]))],
    ['deadline_reached', (t, m) => t.stageOf(m, done('p0', 'x'), { callDeadlineAt: Date.now() - 1 })],
    ['invalid_reply', (t, m) => {
      const text = '{"id":"p0","id":"p0","acceptedModel":"' + model + '","acceptedProfile":"high","reply":"x"}'
      return { ...t.stageOf(m, done('p0', 'x')), reply: text, resultHash: sha(text) }
    }],
  ]
  for (const [code, make] of cases) {
    const t = await open()
    const { message, reply } = t.turn()
    t.deliver(make(t, message))
    const last = t.sent.at(-1)
    assert.equal(last.type, 'stageRejected', code)
    assert.equal(last.reasonCode, code)
    assert(!t.reads.log.includes('release'))
    assert.equal(t.transport.ended(), code)
    await assert.rejects(reply)
  }
})

test('cancel discards a staged slot once, a stalled SDK and a held reply time out', async () => {
  const t = await open()
  const { message, reply } = t.turn()
  const stage = t.stageOf(message, done('p0', [read('x', { path: 'a' })]))
  t.deliver(stage)
  const cancel = { v: 1, type: 'cancel', conn: 'c1', runId: 'r', attemptId: 'a', step: 0, packetId: 'p0',
    slotId: message.slotId, reasonCode: 'lead_cancelled' }
  t.deliver(cancel)
  t.deliver(cancel)
  assert.deepEqual(t.reads.log.filter(x => x === 'discard'), ['discard'])
  assert.equal(t.transport.ended(), 'cancelled')
  await assert.rejects(reply, /cancelled/)

  const held = await open()
  const h = held.turn()
  held.deliver(held.stageOf(h.message, done('p0', 'x'), { callDeadlineAt: Date.now() + 80 }))
  assert.equal(held.sent.at(-1).type, 'staged')
  await assert.rejects(h.reply, /stage_timeout/)
  assert.deepEqual(held.stops, ['stage_timeout'])

  const stalled = await open({ stallMs: 40 })
  await delay(120)
  assert.equal(stalled.transport.ended(), 'sdk_idle_timeout')
  const busy = await open({ stallMs: 40 })
  await busy.transport.track(() => delay(120))
  assert.equal(busy.transport.ended(), undefined)
  busy.transport.close('done')
})

test('a final-only reply ends the calls, a lost channel or refusal never applies', async () => {
  const t = await open()
  const { message, reply } = t.turn()
  const stage = t.stageOf(message, done('p0', JSON.stringify({ state: 'DONE', body: 'x' })), { finalOnly: true, callsLeft: 0 })
  t.deliver(stage)
  t.deliver(t.releaseOf(stage, t.sent.at(-1)))
  ;(await reply).settle!(true)
  assert.equal(t.transport.continuable(), false)
  await assert.rejects(t.turn('p1').reply, /final_invalid/)

  const lost = await open()
  const l = lost.turn()
  const s = lost.stageOf(l.message, done('p0', [read('x', { path: 'a' })]))
  lost.deliver(s)
  lost.deliver(lost.releaseOf(s, lost.sent.at(-1)))
  const held = await l.reply
  lost.drop()
  assert.throws(() => held.settle!(true), /channel_closed/)
  assert.deepEqual(lost.reads.log.slice(-1), ['discard'])
  assert(!lost.sent.some(m => m.type === 'applied'))

  const refused = await open()
  const r = refused.turn()
  const rs = refused.stageOf(r.message, done('p0', 'x'))
  refused.deliver(rs)
  refused.deliver(refused.releaseOf(rs, refused.sent.at(-1)))
  // The bridge did not accept the released reply: refused, never applied.
  const response = await r.reply
  assert.throws(() => response.settle!(false), /aborted/)
  assert.equal(refused.sent.at(-1).type, 'refused')
  assert.equal(refused.sent.at(-1).reasonCode, 'invalid_reply')
  assert(!refused.sent.some(m => m.type === 'applied'))
  assert.equal(refused.transport.ended(), 'aborted')
})

test('a stop is clean only with nothing released left in flight', async () => {
  // Staged, not released: clean.
  const staged = await open()
  const a = staged.turn()
  staged.deliver(staged.stageOf(a.message, done('p0', [read('x', { path: 'a.txt' })])))
  staged.drop()
  assert.equal(staged.transport.ended(), 'channel_closed')
  assert.equal(staged.transport.clean(), true)
  // Applied batch whose call has not run yet: not clean.
  const owed = await open()
  const b = owed.turn()
  const sb = owed.stageOf(b.message, done('p0', [read('x', { path: 'a.txt' })]))
  owed.deliver(sb)
  owed.deliver(owed.releaseOf(sb, owed.sent.at(-1)))
  ;(await b.reply).settle!(true)
  owed.drop()
  assert.equal(owed.transport.clean(), false)
  // A tool running when the session ends: not clean, even after it returns.
  const running = await open()
  const c = running.turn()
  const sc = running.stageOf(c.message, done('p0', [read('x', { path: 'a.txt' })]))
  running.deliver(sc)
  running.deliver(running.releaseOf(sc, running.sent.at(-1)))
  ;(await c.reply).settle!(true)
  let finish!: () => void
  const tool = running.transport.track(() => new Promise<void>(resolve => { finish = resolve }))
  running.drop()
  finish()
  await tool
  assert.equal(running.transport.clean(), false)
  // A reply handed to the bridge but refused there took no effect: clean.
  const dropped = await open()
  const d = dropped.turn()
  const sd = dropped.stageOf(d.message, done('p0', 'final text'))
  dropped.deliver(sd)
  dropped.deliver(dropped.releaseOf(sd, dropped.sent.at(-1)))
  const handed = await d.reply
  assert.throws(() => handed.settle!(false))
  assert.equal(dropped.sent.at(-1).type, 'refused')
  assert.equal(dropped.transport.ended(), 'aborted')
  assert.equal(dropped.transport.clean(), true)
})

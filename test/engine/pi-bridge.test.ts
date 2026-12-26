import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeContext, type ToolCall } from '@earendil-works/pi-ai'
import { createPiBridge } from '../../src/harness/pi-bridge.ts'

const grant = 'Use only the assigned tools within the current grant.'
const inspect = { name: 'inspect', description: 'Read', parameters: { type: 'object' } }
const call = (id: string, name = 'inspect'): ToolCall => ({ type: 'toolCall', id, name, arguments: { path: 'a' } })
const image = { type: 'image' as const, mimeType: 'image/png', data: 'AQ==' }
const hidden = { details: 'PRIVATE', textSignature: 'PRIVATE', thoughtSignature: 'PRIVATE', sessionId: 'PRIVATE' }

function context() {
  return normalizeContext({ messages: [
    { role: 'system', content: 'PRIVATE', timestamp: 1, toolsAdded: [{ ...inspect, ...hidden }],
      sections: { tools: 'Tools', rules: 'Rules', model: 'PRIVATE', cwd: 'PRIVATE', docs: 'PRIVATE',
        preamble: grant + ' PRIVATE', addendum: '<addendum>\n' + grant + '\n</addendum>' } },
    { role: 'user', timestamp: 2, content: [{ type: 'text', text: 'Task' }] },
    { role: 'user', timestamp: 3, content: [{ ...image, ...hidden }] },
    { role: 'assistant', timestamp: 4, api: 'ilson', model: 'PRIVATE', provider: 'ilson', stopReason: 'toolUse',
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'thinking', thinking: 'PRIVATE' }, { type: 'text', text: 'Check', ...hidden },
        { ...call('old'), ...hidden }] },
    { role: 'toolResult', timestamp: 5, toolName: 'inspect', toolCallId: 'old', isError: false,
      content: [{ type: 'text', text: 'Result', ...hidden }, { ...image, ...hidden }], ...hidden },
  ] })
}

test('only the public task transcript crosses the bridge, with no shared parameters or arguments', async () => {
  const ctx = context()
  const before = JSON.stringify(ctx)
  const receive = createPiBridge(async packet => {
    assert.match(packet.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    assert.doesNotMatch(JSON.stringify(packet), /PRIVATE/)
    assert.deepEqual(packet.tools, [inspect])
    assert.deepEqual(packet.instructions, ['Tools', 'Rules', grant])
    const parts = packet.messages[2]!.content
    assert.deepEqual(packet.messages, [
      { role: 'user', content: [{ type: 'text', text: 'Task' }] },
      { role: 'user', content: [image] },
      { role: 'assistant', content: [{ type: 'text', text: 'Check' }, call('old')] },
      { role: 'toolResult', toolName: 'inspect', toolCallId: 'old', isError: false,
        content: [{ type: 'text', text: 'Result' }, image] },
    ])
    Object.assign(packet.tools[0]!.parameters as object, { type: 'changed' })
    assert(Array.isArray(parts))
    parts[1].arguments.path = 'changed'
    return { id: packet.id, reply: [{ ...call('new'), ...hidden }] }
  })
  assert.deepEqual(await receive(ctx), [call('new')])
  assert.equal(JSON.stringify(ctx), before)
})

test('each turn uses the current tool delta and pins its allowed names before exchange', async () => {
  const next = { ...inspect, name: 'other' }
  const changed = normalizeContext({ messages: [
    { role: 'system', content: '', timestamp: 1, toolsAdded: [inspect] },
    { role: 'user', content: 'Task', timestamp: 2 },
    { role: 'system', content: '', timestamp: 3, toolsAdded: [next], toolsRemoved: [{ name: 'inspect' }],
      sections: { preamble: grant, addendum: 'PRIVATE' } },
  ] })
  const receive = createPiBridge(async packet => {
    if (packet.messages.length > 1) return { id: packet.id, reply: 'done' }
    assert.deepEqual(packet.tools, [next])
    assert.deepEqual(packet.instructions, [grant])
    packet.tools[0]!.name = 'inspect'
    return { id: packet.id, reply: [call('forged')] }
  })
  assert.equal(await receive(context()), 'done')
  await assert.rejects(receive(changed), /Invalid/)
})

test('empty replies, unauthorized calls, duplicate and replayed IDs fail without partially accepting a batch', async () => {
  const bad = ['  ', [], [call('')], [call('x', 'other')], [call('old')], [call('x'), call('x')]]
  const replies = [...bad, [call('x')], [call('x')]]
  const receive = createPiBridge(async ({ id }) => ({ id, reply: replies.shift()! }))
  for (let i = 0; i < bad.length; i++) await assert.rejects(receive(context()), /Empty|Invalid/)
  assert.deepEqual(await receive(context()), [call('x')])
  await assert.rejects(receive(context()), /Invalid/)
})

test('no automatic resend on failure; an earlier request ID cannot complete the next turn', async () => {
  const ids: string[] = []
  const receive = createPiBridge(async ({ id }) => {
    ids.push(id)
    if (ids.length === 1) throw new Error('offline')
    return { id: ids[0]!, reply: 'late' }
  })
  await assert.rejects(receive(context()), /offline/)
  assert.equal(ids.length, 1)
  await assert.rejects(receive(context()), /Mismatched/)
  assert.equal(new Set(ids).size, 2)
})

test('abort rejects promptly without overlapping an unfinished exchange or accepting its late calls', async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers<{ id: string, reply: ToolCall[] }>()
  let first = ''
  const receive = createPiBridge(({ id }, signal) => {
    if (first) return Promise.resolve({ id, reply: [call('a')] })
    assert.equal(signal, controller.signal)
    first = id
    return pending.promise
  })
  await assert.rejects(receive(context(), AbortSignal.abort()), { name: 'AbortError' })
  const live = receive(context(), controller.signal)
  await assert.rejects(receive(context()), /busy/)
  controller.abort()
  await assert.rejects(live, { name: 'AbortError' })
  await assert.rejects(receive(context()), /busy/)
  pending.resolve({ id: first, reply: [call('a')] })
  await pending.promise
  assert.deepEqual(await receive(context()), [call('a')])
})

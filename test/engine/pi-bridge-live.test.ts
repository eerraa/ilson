import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import type { ToolCall } from '@earendil-works/pi-ai'
import { createPiBridge } from '../../src/harness/pi-bridge.ts'
import { ilsonTools } from '../../src/harness/pi-ilson.ts'
import { openPiWorkflow } from '../../src/harness/pi.ts'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
import { hash } from '../../src/worker/protocol.ts'
import { engine, read } from './fixture.ts'

type Packet = Parameters<Parameters<typeof createPiBridge>[0]>[0]
// This bridge receives direct MCP file pages, not the values inside pc_code.
const directFile = fileOutputs.pc_read.options[0].extend({ partialLine: z.literal(true).optional() })

test('Pi bridge carries live Ilson reads and the grant through a missing-evidence follow-up', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const reader = await c.add('reader', [])
  const tools = await ilsonTools(c.rpc, reader.agent, ['pc_read', 'pc_glob'])
  const privateDir = join(f.root, 'session')
  mkdirSync(privateDir)
  const file = join(f.project, read.path)
  const task = 'Inspect the current test.txt'
  const inspect = (id: string): ToolCall => ({ type: 'toolCall', id, name: 'pc_read', arguments: { ...read } })
  const steps = [[inspect('initial')], 'candidate', [inspect('recheck')], 'confirmed']
  const packets: Packet[] = []
  const proposals: string[] = []
  const receive = createPiBridge(async packet => {
    packets.push(structuredClone(packet))
    const reply = steps.shift()
    assert.ok(reply, 'Unexpected extra turn')
    // The fixture changes after the first read, before the host checks the proposal.
    if (reply === 'candidate') writeFileSync(file, 'new revision')
    return { id: packet.id, reply }
  })
  const { session, run }: Awaited<ReturnType<typeof openPiWorkflow>> = await openPiWorkflow({
    cwd: f.project, privateDir, scope: reader.key + '/inspect', tools, receive, enabled: true, effort: 'high', followUps: 2,
    async evidence(answer) {
      proposals.push(answer)
      const last = session.messages.findLast(m => m.role === 'toolResult')
      assert.ok(last?.role === 'toolResult' && last.content[0]?.type === 'text')
      const result = directFile.parse(JSON.parse(last.content[0].text))
      assert.equal(result.partialLine, undefined)
      assert.equal(result.nextCursor, null)
      const revision = hash(readFileSync(file))
      return { revision, checked: result.version, status: revision === result.version ? 'passed' : 'missing' } as const
    },
  })
  try {
    const revision = hash('new revision')
    assert.deepEqual(await run(task), { revision, checked: revision, status: 'passed' })
    assert.deepEqual(proposals, ['candidate', 'confirmed'])
    assert.equal(packets.length, 4)
    for (const packet of packets) {
      assert.deepEqual(packet.tools.map(tool => tool.name).sort(), ['pc_glob', 'pc_read'])
      const tool = packet.tools.find(tool => tool.name === 'pc_read')
      assert.ok(tool?.description)
      const guide = packet.instructions.join('\n')
      assert.match(guide, /Use pc_read to examine files/)
      assert.match(guide, /folder and available access/)
      assert.doesNotMatch(guide, /GUIDE\.md|madang|agent-profiles/i)
      assert.match(guide, /pc_glob/)
      assert.doesNotMatch(guide, /pc_write|pc_edit|<cwd>|node_modules/)
      const schema = JSON.stringify(tool.parameters) ?? ''
      assert.match(schema, /"path"/)
      assert.doesNotMatch(schema, /"agent"/)
      assert.match(packet.instructions.join('\n'), /Use only the assigned tools within the current grant\./)
      assert.ok(packet.messages.some(m => m.role === 'user' && JSON.stringify(m.content)?.includes(task)))
    }
    const messages = (turn: number, role: string) =>
      packets[turn]!.messages.filter(m => m.role === role).map(m => JSON.stringify(m.content))
    assert.match(messages(1, 'assistant').at(-1)!, /pc_read/)
    assert.match(messages(1, 'toolResult').at(-1)!, /original/)
    assert.match(messages(2, 'assistant').at(-1)!, /candidate/)
    assert.match(messages(2, 'user').at(-1)!, /Current evidence: .*missing/)
    const results = messages(3, 'toolResult')
    assert.equal(results.length, 2)
    assert.match(results[0]!, /original/)
    assert.match(results[1]!, /new revision/)
  } finally { session.dispose() }
})

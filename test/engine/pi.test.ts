import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { getCurrentSystemPrompt, type ToolCall } from '@earendil-works/pi-ai'
import { openPiWorkflow } from '../../src/harness/pi.ts'

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'ilson-session-'))
  const cwd = join(folder, 'project'), privateDir = join(folder, 'private')
  mkdirSync(cwd)
  mkdirSync(privateDir)
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))
  let calls = 0
  const tools = [{
    name: 'inspect', label: 'Inspect', description: 'Read a snapshot',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      calls++
      return { content: [{ type: 'text' as const, text: 'snapshot' }], details: {} }
    },
  }]
  const history = SessionManager.create(cwd, privateDir)
  const options = { cwd, privateDir, scope: 'worker/task', tools, history, followUps: 1, enabled: true, effort: 'persistent' as const }
  return { options, count: () => calls }
}
const call = (id: string, name = 'inspect'): ToolCall => ({ type: 'toolCall', name, id, arguments: {} })
const pass = { revision: 'r2', checked: 'r2', status: 'passed' as const, op: 'check-2' }

test('Pi includes approved tool guidance and the grant limit even with harness guidance off', async t => {
  const { options } = fixture(t)
  const tools = options.tools.map(tool => ({ ...tool,
    promptSnippet: 'Inspect the assigned snapshot',
    promptGuidelines: ['Compare snapshot IDs before reuse.'],
  }))
  let system = ''
  const { session, run } = await openPiWorkflow({ ...options, tools, enabled: false,
    async receive(context) {
      // Only count system content sent to the host, not tool metadata or user messages.
      system = getCurrentSystemPrompt(context.messages)
      return 'done'
    },
    async evidence() { return pass },
  })
  try {
    assert.deepEqual(session.getActiveToolNames(), ['inspect'])
    assert.deepEqual(await run('Check'), pass)
    assert.match(system, /Inspect the assigned snapshot/)
    assert.match(system, /Compare snapshot IDs before reuse\./)
    assert.match(system, /Use only the assigned tools within the current grant\./)
  } finally { session.dispose() }
})

test('Pi dispatches only assigned tools, preserves turn hooks, and rejects stale passes', async t => {
  const { options, count } = fixture(t)
  const steps = [[call('a'), call('b','bash')], 'done', [call('c')], 'checked']
  const requests: string[] = []
  const { session, run } = await openPiWorkflow({ ...options,
    async receive(context) {
      requests.push(JSON.stringify(context.messages))
      return steps.shift()!
    },
    async evidence(answer) { return answer === 'checked' ? pass : { ...pass, checked: 'r1' } },
  })
  try {
    assert.deepEqual(session.getActiveToolNames(), ['inspect'])
    assert.deepEqual(await run('Inspect the work'), pass)
    assert.equal(count(), 2)
    assert.equal(requests.length, 4)
    assert.match(requests[0]!, /first pass/)
    assert.match(requests[1]!, /snapshot/)
    assert.match(requests[2]!, /Current evidence/)
    assert.equal(options.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.evidence').length, 2)
  } finally { session.dispose() }
  const history = SessionManager.open(options.history.getSessionFile()!, options.privateDir)
  await assert.rejects(openPiWorkflow({ ...options, history, scope: 'other',
    async receive() { return 'wrong' }, async evidence() { return pass },
  }), /scope/)
  let restored = ''
  const second = await openPiWorkflow({ ...options, history,
    async receive(ctx) { restored = JSON.stringify(ctx.messages); return 'resumed' },
    async evidence() { return pass },
  })
  try {
    assert.deepEqual(await second.run('Continue'), pass)
    assert.match(restored, /receipts/)
    assert.match(restored, /Inspect the work/)
    assert.match(restored, /Prior receipt/)
    second.compact('Retain the original objective', 300)
    assert.deepEqual(await second.run('Audit'), pass)
    assert.match(restored, /Retain the original objective/)
    assert.match(restored, /check-2/)
    assert.doesNotMatch(restored, /Inspect the work/)
  } finally { second.session.dispose() }
})

test('blocked or interrupted evidence never triggers a new model request, failed checks exhaust only the host budget', async t => {
  for (const status of ['blocked', 'interrupted', 'failed'] as const) {
    const { options } = fixture(t)
    let turns = 0
    const { session, run } = await openPiWorkflow({ ...options,
      async receive() { turns++; return 'done' },
      async evidence() { return { ...pass, status } },
    })
    try {
      assert.equal((await run('Test')).status, status)
      assert.equal(turns, status === 'failed' ? 2 : 1)
    } finally { session.dispose() }
  }
})

test('a blocked goal makes no request and leaves the next authorized turn usable', async t => {
  const { options } = fixture(t)
  let turns = 0, checks = 0
  const { session, run } = await openPiWorkflow({ ...options,
    async receive() { turns++; return 'done' },
    async evidence() { checks++; return pass },
  })
  try {
    assert.equal((await run('Wait', { goal: 'blocked' })).status, 'blocked')
    assert.deepEqual([turns, checks], [0, 0])
    assert.deepEqual(await run('Check'), pass)
    assert.deepEqual([turns, checks], [1, 1])
  } finally { session.dispose() }
})

test('transport failure is not a pass and never automatically retries a tool', async t => {
  const { options, count } = fixture(t)
  const { session, run } = await openPiWorkflow({ ...options,
    async receive() { if (count()) throw new Error('offline'); return [call('a')] },
    async evidence() { return pass },
  })
  try {
    await assert.rejects(run('Inspect'), /Incomplete/)
    assert.equal(count(), 1)
  } finally { session.dispose() }
})

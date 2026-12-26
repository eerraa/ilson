import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { composeHarness as compose, persistences, reviewGuide } from '../../src/effort.ts'
import { openPiWorkflow } from '../../src/harness/pi.ts'
import { openIlsonTask } from '../../src/pi-task.ts'
import { engine, until } from './fixture.ts'

function piFixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'ilson-axes-'))
  const cwd = join(folder, 'project'), privateDir = join(folder, 'private')
  mkdirSync(cwd)
  mkdirSync(privateDir)
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))
  const tools = [{
    name: 'inspect', label: 'Inspect', description: 'Read a snapshot',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { return { content: [{ type: 'text' as const, text: 'ok' }], details: {} } },
  }]
  const history = SessionManager.create(cwd, privateDir)
  return { cwd, privateDir, tools, history }
}

async function turn(dir: string, step: number, reply?: unknown) {
  const path = join(dir, 'turn-' + step + '.json')
  await until(() => existsSync(path), 15000)
  const packet = JSON.parse(readFileSync(path, 'utf8'))
  if (reply !== undefined) writeFileSync(join(dir, 'reply-' + step + '.json'), JSON.stringify({ id: packet.id, reply }), { flag: 'wx' })
  return packet
}

test('3-axis separation: cumulative persistence, independent delegation, deadline clamp and caps', () => {
  const now = 1_700_000_000_000
  // 4 cumulative persistence levels on fixed Max
  for (const persistence of persistences) {
    const res = compose({ effort: 'max', persistence, delegation: 'none' }, true, now)
    assert.equal(res.state.selected, 'max')
    assert.equal(res.state.active, 'max')
    assert.equal(res.state.request, 'max')
    assert.equal(res.state.persistence, persistence)
    assert.equal(res.state.delegation, 'none')
    assert.deepEqual(res.state.axes, { persistence, delegation: 'none' })
    const joined = res.instructions.join('\n')
    assert.equal(joined.includes('first pass as a candidate'), persistence !== 'off')
    assert.equal(joined.includes('planning window ends'), persistence === 'window' || persistence === 'review')
    assert.equal(res.deadline !== undefined, persistence === 'window' || persistence === 'review')
  }

  // Proactive delegation does NOT change reasoning effort
  const pro = compose({ effort: 'low', persistence: 'off', delegation: 'proactive', allowDelegation: true }, true, now)
  assert.equal(pro.state.active, 'low')
  assert.equal(pro.state.delegation, 'proactive')
  assert.match(pro.instructions.join('\n'), /delegate independent work/)
  // Permission still overrides delegation
  assert.equal(compose({ effort: 'low', delegation: 'proactive', allowDelegation: false }, true, now).state.delegation, 'none')

  // taskDeadline clamps planning window notice and expiry
  const shortDeadline = now + 90_000
  const clamped = compose({ effort: 'max', persistence: 'window', taskDeadline: shortDeadline }, true, now)
  assert.equal(clamped.deadline, shortDeadline)
  assert.equal(clamped.refreshAt, shortDeadline)
  assert.ok(clamped.instructions.join('\n').includes(new Date(shortDeadline).toISOString()))
  // Already-expired taskDeadline opens no planning window
  const expired = compose({ effort: 'max', persistence: 'window', taskDeadline: now }, true, now)
  assert.equal(expired.deadline, undefined)
  assert.equal(expired.state.budgetStart, null)

  // restricted and child cap persistence at 'guide' and disable delegation
  const restricted = compose({ effort: 'max', persistence: 'review', delegation: 'proactive', allowDelegation: true, restricted: true }, true, now)
  assert.equal(restricted.state.persistence, 'guide')
  assert.equal(restricted.state.delegation, 'none')
  assert.equal(restricted.deadline, undefined)
  assert.ok(restricted.instructions.join('\n').includes('first pass as a candidate'))

  // child inherits axes from parent checkpoint, capped at guide & no delegation
  const parent = compose({ effort: 'max', persistence: 'review', delegation: 'proactive', allowDelegation: true }, true, now)
  const child = compose({ previous: parent.state, event: 'child', allowDelegation: true }, true, now + 1000)
  assert.equal(child.state.persistence, 'guide')
  assert.equal(child.state.delegation, 'none')
  assert.deepEqual(child.state.axes, { persistence: 'review', delegation: 'proactive' })
  assert.equal(child.deadline, undefined)

  // plan mode disables persistence & delegation
  const plan = compose({ effort: 'max', persistence: 'review', delegation: 'proactive', allowDelegation: true, mode: 'plan' }, true, now)
  assert.equal(plan.state.selected, 'medium')
  assert.equal(plan.state.persistence, 'off')
  assert.equal(plan.state.delegation, 'none')
  assert.equal(plan.deadline, undefined)

  // disabled (!enabled) in axis mode disables both persistence and delegation even with allowDelegation: true
  const disabled = compose({ effort: 'max', persistence: 'review', delegation: 'proactive', allowDelegation: true }, false, now)
  assert.equal(disabled.state.persistence, 'off')
  assert.equal(disabled.state.delegation, 'none')
  assert.equal(disabled.deadline, undefined)

  // Shortening taskDeadline on step re-emits updated planning window notice without duplicating unchanged deadline
  const stepSame = compose({ previous: clamped.state, event: 'step', persistence: 'window', taskDeadline: shortDeadline }, true, now + 1000)
  assert.equal(stepSame.deadline, shortDeadline)
  assert.doesNotMatch(stepSame.instructions.join('\n'), /planning window ends/)
  const shorter = now + 45_000
  const stepShorter = compose({ previous: stepSame.state, event: 'step', persistence: 'window', taskDeadline: shorter }, true, now + 2000)
  assert.equal(stepShorter.deadline, shorter)
  assert.ok(stepShorter.instructions.join('\n').includes(new Date(shorter).toISOString()))

  // Transition messages: window -> guide retires planning window; guide -> off retires persistent follow-up
  const win = compose({ effort: 'max', persistence: 'window' }, true, now)
  const toGuide = compose({ previous: win.state, persistence: 'guide' }, true, now + 1000)
  assert.match(toGuide.instructions.join('\n'), /previous planning window no longer applies/)
  assert.doesNotMatch(toGuide.instructions.join('\n'), /End persistent follow-up/)
  const toOff = compose({ previous: toGuide.state, persistence: 'off' }, true, now + 2000)
  assert.match(toOff.instructions.join('\n'), /End persistent follow-up/)
})

test('axis mode enforces strict preset exclusivity across all effort sources and fails closed on unavailable effort', () => {
  const prevPersistent = compose({ effort: 'persistent' }).state
  const prevUltra = compose({ effort: 'ultra' }).state
  const badCases = [
    { effort: 'persistent', persistence: 'guide' },
    { effort: 'ultra', delegation: 'proactive' },
    { effort: 'max', persistence: 'guide', modelDefault: 'persistent' },
    { effort: 'max', persistence: 'guide', collaboration: { mode: 'default', effort: 'ultra' } },
    { previous: prevPersistent, persistence: 'guide' },
    { previous: prevUltra, delegation: 'explicit' },
    { previous: prevPersistent, event: 'child', persistence: 'guide', childDefault: 'high' },
    { previous: compose({ effort: 'max', persistence: 'guide' }).state, event: 'child', childDefault: 'persistent' },
    { previous: compose({ effort: 'max', persistence: 'guide' }).state, event: 'child', roleEffort: 'ultra' },
  ]
  for (const input of badCases) {
    assert.throws(() => compose(input as any), /Preset and policy axes are exclusive/)
  }

  // Axis mode refuses unavailable requested effort instead of stepping down
  assert.throws(() => compose({ effort: 'max', persistence: 'guide', available: ['low', 'high'] }), /Requested effort unavailable/)
  // Plan mode forces 'medium'; in axis mode, missing 'medium' in available must also fail closed
  assert.throws(() => compose({ effort: 'max', persistence: 'guide', mode: 'plan', available: ['low', 'high', 'max'] }), /Requested effort unavailable/)
})

test('Pi post-pass review handles unchanged, improved, regressed (new & same rev), separate budget and no resurrection', async t => {
  // 1. unchanged: first pass -> review -> same revision pass -> done
  {
    const f = piFixture(t)
    const prompts: string[] = []
    const wf = await openPiWorkflow({
      ...f, scope: 's-unchanged', enabled: true, effort: 'max', persistence: 'review', followUps: 0,
      async receive(ctx) { prompts.push(JSON.stringify(ctx.messages)); return 'ok' },
      async evidence() { return { revision: 'r1', checked: 'r1', status: 'passed' } },
    })
    try {
      const res = await wf.run('Task')
      assert.equal(res.status, 'passed')
      assert.equal(res.review, 'unchanged')
      assert.equal(prompts.length, 2)
      assert.ok(prompts[1]!.includes(reviewGuide))
      // Second run in the same scope must NOT re-trigger review
      const res2 = await wf.run('Follow-up')
      assert.equal(res2.status, 'passed')
      assert.equal(res2.review, undefined)
      assert.equal(prompts.length, 3)
    } finally { wf.session.dispose() }
  }

  // 2. improved + separate budget: first fail uses followUps=1, then pass STILL triggers 1 review turn -> new revision pass
  {
    const f = piFixture(t)
    const seq = [
      { revision: 'r0', checked: 'r0', status: 'failed' as const },
      { revision: 'r1', checked: 'r1', status: 'passed' as const },
      { revision: 'r2', checked: 'r2', status: 'passed' as const },
    ]
    let turns = 0
    const wf = await openPiWorkflow({
      ...f, scope: 's-improved', enabled: true, effort: 'max', persistence: 'review', followUps: 1,
      async receive() { turns++; return 'step-' + turns },
      async evidence() { return seq.shift()! },
    })
    try {
      const res = await wf.run('Task')
      assert.equal(turns, 3)
      assert.equal(res.status, 'passed')
      assert.equal(res.revision, 'r2')
      assert.equal(res.review, 'improved')
      const reviews = f.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal(reviews.length, 2)
      assert.equal((reviews[0] as any).data.status, 'started')
      assert.equal((reviews[1] as any).data.status, 'improved')
      assert.equal((reviews[1] as any).data.evidenceStatus, 'passed')
    } finally { wf.session.dispose() }
  }

  // 3. regressed (new revision failed, followUps=0) NEVER reverts to first pass
  {
    const f = piFixture(t)
    const seq = [
      { revision: 'r1', checked: 'r1', status: 'passed' as const },
      { revision: 'r2', checked: 'r2', status: 'failed' as const },
    ]
    const wf = await openPiWorkflow({
      ...f, scope: 's-regressed', enabled: true, effort: 'max', persistence: 'review', followUps: 0,
      async receive() { return 'reply' },
      async evidence() { return seq.shift()! },
    })
    try {
      const res = await wf.run('Task')
      assert.equal(res.status, 'failed')
      assert.equal(res.revision, 'r2')
      assert.equal(res.review, 'regressed')
    } finally { wf.session.dispose() }
  }

  // 4. regressed on SAME revision (missing check) repairs using remaining followUps while preserving review='regressed'
  {
    const f = piFixture(t)
    const seq = [
      { revision: 'r1', checked: 'r1', status: 'passed' as const },
      { revision: 'r1', checked: 'r0', status: 'passed' as const }, // stale -> missing on same rev
      { revision: 'r1', checked: 'r1', status: 'passed' as const },
    ]
    let turns = 0
    const wf = await openPiWorkflow({
      ...f, scope: 's-same-rev-missing', enabled: true, effort: 'max', persistence: 'review', followUps: 1,
      async receive() { turns++; return 'reply' },
      async evidence() { return seq.shift()! },
    })
    try {
      const res = await wf.run('Task')
      assert.equal(turns, 3)
      assert.equal(res.status, 'passed')
      assert.equal(res.review, 'regressed')
      const rev = f.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal((rev[1] as any).data.status, 'regressed')
      assert.equal((rev[1] as any).data.evidenceStatus, 'missing')
    } finally { wf.session.dispose() }
  }

  // 5. interrupted right after ilson.review 'started' -> resume must NOT open a second review turn
  {
    const f = piFixture(t)
    let calls = 0
    const wf1 = await openPiWorkflow({
      ...f, scope: 's-interrupted', enabled: true, effort: 'max', persistence: 'review', followUps: 1,
      async receive() {
        calls++
        if (calls === 2) throw new Error('transport dropped during review')
        return 'ok'
      },
      async evidence() { return { revision: 'r1', checked: 'r1', status: 'passed' } },
    })
    try {
      await assert.rejects(wf1.run('Task'), /Incomplete/)
    } finally { wf1.session.dispose() }

    const reopened = SessionManager.open(f.history.getSessionFile()!, f.privateDir)
    let resumeCalls = 0
    const wf2 = await openPiWorkflow({
      ...f, history: reopened, scope: 's-interrupted', enabled: true, effort: 'max', persistence: 'review', followUps: 1,
      async receive() { resumeCalls++; return 'resumed-ok' },
      async evidence() { return { revision: 'r1', checked: 'r1', status: 'passed' } },
    })
    try {
      const res = await wf2.run('Resume')
      assert.equal(res.status, 'passed')
      assert.equal(resumeCalls, 1, 'Resumed session must NOT start a second review turn')
    } finally { wf2.session.dispose() }
  }
})

test('openIlsonTask wires taskDeadline clamp, requestedPolicy metadata, and fail-closed scope binding', async t => {
  const f = await engine(t)
  const c = await f.connect(['--write', '--commands', 'named'])
  const worker = await c.add('axis-worker', ['--write'])
  const priv = join(f.root, 'priv'), ex1 = join(f.root, 'ex1'), ex2 = join(f.root, 'ex2')
  mkdirSync(priv); mkdirSync(ex1); mkdirSync(ex2)

  const deadline = Date.now() + 90_000
  const baseOpts = {
    agent: worker.agent, generation: 'g1', task: 'axes-task', rpc: c.rpc,
    cwd: f.project, privateDir: priv, exchangeDir: ex1,
    authorized: () => true, deadline, followUps: 1,
    effort: 'max' as const, persistence: 'review' as const, delegation: 'none' as const,
    allow: ['pc_read'] as const,
    async evidence(answer: string) {
      return answer === 'improved'
        ? { status: 'passed' as const, revision: 'r2', checked: 'r2' }
        : { status: 'passed' as const, revision: 'r1', checked: 'r1' }
    },
  }

  // Preset + axis rejected immediately before session creation
  await assert.rejects(openIlsonTask({ ...baseOpts, effort: 'persistent' }), /Preset and policy axes are exclusive/)

  const flow = await openIlsonTask(baseOpts)
  try {
    const p = flow.run('Solve')
    const t0 = await turn(ex1, 0, 'first-pass')
    assert.equal(t0.requestedProfile, 'max')
    assert.deepEqual(t0.requestedPolicy, { reasoning: 'max', persistence: 'review', delegation: 'none' })
    // Clamped to actual 90s deadline, NOT 24h
    assert.ok(JSON.stringify(t0.messages).includes(new Date(deadline).toISOString()))
    const t1 = await turn(ex1, 1, 'improved')
    assert.ok(JSON.stringify(t1.messages).includes(reviewGuide))
    const res = await p
    assert.equal(res.status, 'passed')
    assert.equal(res.review, 'improved')
    assert.equal((await turn(ex1, 2)).closed, true)
  } finally { flow.dispose() }

  // Resume with altered persistence or followUps fails closed on scope mismatch
  await assert.rejects(openIlsonTask({ ...baseOpts, resume: flow.filename, exchangeDir: ex2, persistence: 'window' }), /scope/)
  await assert.rejects(openIlsonTask({ ...baseOpts, resume: flow.filename, exchangeDir: ex2, followUps: 2 }), /scope/)
})

test('Pi review handles abort during evidence, repair-turn auth/deadline guards, dangling started recovery, and runtime run() axis rejection', async t => {
  // 1. Aborting while awaiting review evidence must record interrupted, NEVER passed/unchanged
  {
    const f = piFixture(t)
    let evCalls = 0
    let abortRun: (() => void) | undefined
    const wf = await openPiWorkflow({
      ...f, scope: 's-abort-evidence', enabled: true, effort: 'max', persistence: 'review', followUps: 1,
      async receive() { return 'ok' },
      async evidence() {
        evCalls++
        if (evCalls === 2) {
          abortRun?.()
          await new Promise(r => setTimeout(r, 10))
        }
        return { revision: 'r1', checked: 'r1', status: 'passed' }
      },
    })
    abortRun = () => { void wf.session.abort() }
    try {
      const res = await wf.run('Task')
      assert.equal(res.status, 'interrupted')
      assert.equal(res.review, 'interrupted')
      const reviews = f.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal(reviews.length, 2)
      assert.equal((reviews[1] as any).data.status, 'interrupted')
    } finally { wf.session.dispose() }
  }

  // 1b. Aborting while host.evidence() throws during review still returns interrupted contract (never Incomplete Pi workflow)
  {
    const f = piFixture(t)
    let evCalls = 0
    let abortRun: (() => void) | undefined
    const wf = await openPiWorkflow({
      ...f, scope: 's-abort-throw', enabled: true, effort: 'max', persistence: 'review', followUps: 1,
      async receive() { return 'ok' },
      async evidence() {
        evCalls++
        if (evCalls === 2) {
          abortRun?.()
          throw new Error('AbortError')
        }
        return { revision: 'r1', checked: 'r1', status: 'passed' }
      },
    })
    abortRun = () => { void wf.session.abort() }
    try {
      const res = await wf.run('Task')
      assert.equal(res.status, 'interrupted')
      assert.equal(res.review, 'interrupted')
      const reviews = f.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal(reviews.length, 2)
      assert.equal((reviews[1] as any).data.status, 'interrupted')
    } finally { wf.session.dispose() }
  }

  // 2a. Deadline expiring during review verification returns interrupted instead of passed/unchanged (deterministic clock)
  {
    const f = piFixture(t)
    let clock = 1_700_000_000_000
    let turns = 0
    const wf = await openPiWorkflow({
      ...f, scope: 's-review-deadline', enabled: true, effort: 'max', persistence: 'review', followUps: 2,
      taskDeadline: clock + 10_000, now: () => clock,
      async receive() { turns++; return 'turn-' + turns },
      async evidence() {
        if (turns === 2) clock += 20_000
        return { revision: 'r1', checked: 'r1', status: 'passed' }
      },
    })
    try {
      const res = await wf.run('Task')
      assert.equal(turns, 2)
      assert.equal(res.status, 'interrupted')
      assert.equal(res.review, 'interrupted')
    } finally { wf.session.dispose() }
  }

  // 2b. Authorization revoked during review verification stops instead of returning passed/unchanged
  {
    const f = piFixture(t)
    let turns = 0
    let authorized = true
    const wf = await openPiWorkflow({
      ...f, scope: 's-review-auth', enabled: true, effort: 'max', persistence: 'review', followUps: 2,
      checkAuthorized() { if (!authorized) throw new Error('Auth revoked') },
      async receive() { turns++; return 'turn-' + turns },
      async evidence() {
        if (turns === 2) authorized = false
        return { revision: 'r1', checked: 'r1', status: 'passed' }
      },
    })
    try {
      await assert.rejects(wf.run('Task'), /Auth revoked/)
      assert.equal(turns, 2)
      const reviews = f.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal(reviews.length, 2)
      assert.equal((reviews[1] as any).data.status, 'interrupted')
    } finally { wf.session.dispose() }
  }

  // 2c. Direct openPiWorkflow enforces taskDeadline on repair turns (deterministic clock)
  {
    const f = piFixture(t)
    let clock = 1_700_000_000_000
    let turns = 0
    const wf = await openPiWorkflow({
      ...f, scope: 's-repair-deadline', enabled: true, effort: 'max', persistence: 'window', followUps: 2,
      taskDeadline: clock + 10_000, now: () => clock,
      async receive() { turns++; return 'turn-' + turns },
      async evidence() {
        clock += 20_000
        return { revision: 'r1', checked: 'r1', status: 'failed' }
      },
    })
    try {
      const res = await wf.run('Task')
      assert.equal(turns, 1, 'Expired taskDeadline must block repair turn')
      assert.equal(res.status, 'failed')
    } finally { wf.session.dispose() }
  }

  // 3. Direct openPiWorkflow enforces checkAuthorized() on repair turns after review regression
  {
    const f = piFixture(t)
    let turns = 0
    let authChecks = 0
    const wf = await openPiWorkflow({
      ...f, scope: 's-repair-auth', enabled: true, effort: 'max', persistence: 'review', followUps: 2,
      checkAuthorized() {
        authChecks++
        if (authChecks >= 3) throw new Error('Auth revoked')
      },
      async receive() { turns++; return 'turn-' + turns },
      async evidence() {
        if (turns === 1) return { revision: 'r1', checked: 'r1', status: 'passed' }
        return { revision: 'r2', checked: 'r2', status: 'failed' }
      },
    })
    try {
      await assert.rejects(wf.run('Task'), /Auth revoked/)
      assert.equal(turns, 2, 'Revoked authorization must block repair turn')
      const reviews = f.history.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal((reviews[1] as any).data.status, 'regressed')
    } finally { wf.session.dispose() }
  }

  // 4. Reopening a session with a dangling ilson.review 'started' entry appends closing 'interrupted' and prevents re-review
  {
    const f = piFixture(t)
    const wfInit = await openPiWorkflow({
      ...f, scope: 's-dangling-started', enabled: true, effort: 'max', persistence: 'review', followUps: 0,
      async receive() { return 'ok' },
      async evidence() { return { revision: 'r1', checked: 'r1', status: 'failed' } },
    })
    try { await wfInit.run('Initial') } finally { wfInit.session.dispose() }
    // Simulate hard process crash right after 'started' was persisted (no closing entry on disk)
    f.history.appendCustomEntry('ilson.review', { status: 'started', baseRevision: 'r1' })
    const reopened = SessionManager.open(f.history.getSessionFile()!, f.privateDir)
    let resumeTurns = 0
    const wfReopened = await openPiWorkflow({
      ...f, history: reopened, scope: 's-dangling-started', enabled: true, effort: 'max', persistence: 'review', followUps: 0,
      async receive() { resumeTurns++; return 'after-crash' },
      async evidence() { return { revision: 'r1', checked: 'r1', status: 'passed' } },
    })
    try {
      const reviews = reopened.getBranch().filter(e => e.type === 'custom' && e.customType === 'ilson.review')
      assert.equal(reviews.length, 2)
      assert.equal((reviews[0] as any).data.status, 'started')
      assert.deepEqual((reviews[1] as any).data, { status: 'interrupted', baseRevision: 'r1', evidenceStatus: 'interrupted' })
      const res = await wfReopened.run('Resume after crash')
      assert.equal(res.status, 'passed')
      assert.equal(resumeTurns, 1)
    } finally { wfReopened.session.dispose() }
  }

  // 5. Runtime injection of persistence / delegation / taskDeadline into run() is rejected
  {
    const f = piFixture(t)
    const wf = await openPiWorkflow({
      ...f, scope: 's-runtime-inject', enabled: true, effort: 'max', followUps: 0,
      async receive() { return 'ok' },
      async evidence() { return { revision: 'r1', checked: 'r1', status: 'passed' } },
    })
    try {
      await assert.rejects(wf.run('Task', { persistence: 'review' } as any), /Policy axes are fixed per workflow scope/)
      await assert.rejects(wf.run('Task', { delegation: 'proactive' } as any), /Policy axes are fixed per workflow scope/)
      await assert.rejects(wf.run('Task', { taskDeadline: Date.now() + 1000 } as any), /Policy axes are fixed per workflow scope/)
    } finally { wf.session.dispose() }
  }
})

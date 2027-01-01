import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import fs, { readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { MAX_STORE_TOTAL_CHARS } from '@earendil-works/pi-codemode'
import { agents } from '../../src/core/agents.ts'
import { markPrefix } from '../../src/marks.ts'
import { config, openDatabase } from '../../src/state.ts'
import { storeLimit } from '../../src/worker/journal.ts'
import { toolFailure } from '../../src/worker/protocol.ts'
import { engine, long, read, stall, until } from './fixture.ts'

// Take over the fixture after HTTP shutdown to control arrival and see answers after abort.
async function dispatcher(f: Awaited<ReturnType<typeof engine>>) {
  f.http.close()
  await f.closed
  const db = openDatabase()
  const local = agents(db, f.home, config(), markPrefix(f.home), randomUUID(), Date.now)
  return { ...local, async [Symbol.asyncDispose]() {
    try { await local.close() } finally { db.close() }
  } }
}

function receipts(calls: any[]) {
  return calls.map(({ durationMs, ...receipt }) => {
    assert.ok(Number.isInteger(durationMs) && durationMs >= 0)
    return receipt
  })
}

function earlyFailure(reply: Record<string, any>, code: string, limit: number) {
  assert.deepEqual(receipts(reply.calls), [])
  assert.equal(reply.error.code, code)
  assert.equal(reply.error.line, null)
  assert.ok(reply.error.message.length)
  assert.ok(Buffer.byteLength(JSON.stringify({ calls: reply.calls, error: reply.error })) <= limit)
}

test('a reader can digest files, with strict validation, one call slot and no write access', async t => {
  const f = await engine(t, { callsPerAgent: 1, callsPerConnection: 1, callsOnPC: 1 })
  const a = await (await f.connect()).add('reader', [])
  for (let i = 0; i < 30; i++) writeFileSync(join(f.project, i + '.md'), 'data ' + i)
  const digest = await a.ok('pc_code', { script: `
    const { files } = await tools.pc_glob({pattern: "*.md"})
    const pages = await Promise.all(files.map(path => tools.pc_read({path})))
    const hits = await tools.pc_grep({pattern: "data 25"})
    return [pages.length, pages.reduce((n,p) => n+p.text.length,0), hits.matches.length]` })
  assert.deepEqual(digest.value, [30, 200, 1])
  assert.deepEqual(receipts(digest.calls), [
    { tool: 'pc_glob', code: 'ok' }, { tool: 'pc_read', code: 'ok', count: 30 }, { tool: 'pc_grep', code: 'ok' },
  ])
  const refused = await a.ok('pc_code', { script: `
    await tools.pc_read({path:"test.txt",agent:"other"})
    await tools.pc_read({path:"../outside"})
    await tools.pc_exec({op:"run",program:"x",args:[]})
    return (await tools.pc_write({op:"no",mode:"create",path:"file",content:"private"})).error.code` })
  assert.deepEqual({ ...refused, calls: receipts(refused.calls) }, { calls: [
    { tool: 'pc_read', code: 'invalid' }, { tool: 'pc_read', code: 'refused_path' },
    { tool: 'pc_exec', op: 'run', code: 'denied' }, { tool: 'pc_write', op: 'no', code: 'denied' },
  ], value: 'denied' })
  const log = readFileSync(join(a.state, 'log.jsonl'), 'utf8')
  assert.doesNotMatch(log, /private/)
  const rows = log.trim().split('\n').map(s => JSON.parse(s)).filter(r => r.fromScript)
  assert.equal(rows.length, 36)
  assert.deepEqual(rows.slice(-4).map(r => r.code), ['invalid', 'refused_path', 'denied', 'denied'])
  assert(rows.every(r => r.code === 'ok' ? r.reason === undefined : r.reason.length > 0 && r.reason.length <= 160))
})

test('replays and direct calls share the journal, and a throw keeps earlier receipts', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const { version: base } = await a.ok('pc_read', read)
  const append = { ...read, op: 'append', mode: 'append', base, content: '!' }
  const script = 'return await tools.pc_write(' + JSON.stringify(append) + ')'
  const first = await a.ok('pc_code', { script })
  const again = await a.ok('pc_code', { script })
  assert.deepEqual(again.value, { ...first.value, earlierRun: true })
  assert.deepEqual(receipts(again.calls), receipts(first.calls))
  assert.deepEqual(await a.ok('pc_write', append), { ...first.value, earlierRun: true })
  assert.equal(readFileSync(join(f.project, read.path), 'utf8'), 'original!')
  const edit = { ...read, op: 'edit', base: first.value.version, edits: [{ old: '!', new: '?' }] }
  const reply = await a.call('pc_code', { script: 'await tools.pc_edit(' + JSON.stringify(edit) + ')\nthrow new Error("after edit")' })
  assert.equal(reply.error.code, 'script_error')
  assert.equal(reply.error.line, 2)
  assert.match(reply.error.message, /after edit/)
  assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_edit', op: 'edit', code: 'ok' }])
  assert.equal(readFileSync(join(f.project, read.path), 'utf8'), 'original?')
})

test('only the seven tools reach the host, and returned content stays nested', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('reader', [])
  const reply = await a.ok('pc_code', { script: `
    let loaded = false
    try { await import("node:fs"); loaded = true } catch {}
    return {content: [typeof process, typeof require, typeof fetch, typeof setTimeout,
      typeof pc_code, typeof pc_read, globalThis.constructor.constructor("return typeof process")(), loaded]}` })
  assert.deepEqual(reply, { calls: [], value: { content: [...Array(7).fill('undefined'), false] } })
  const nested = await a.call('pc_code', { script: 'await tools.pc_code({script:"return 1"})' })
  assert.equal(nested.error.code, 'script_error')
  assert.deepEqual(nested.calls, [])
  earlyFailure(await a.call('pc_code', { op: 'outer', script: 'return 1' }), 'invalid', 49152)
})

test('startup loss and cold or expired deadlines have bounded script errors before dispatch', async t => {
  const f = await engine(t, { answerBytes: 128, scriptSeconds: 5 })
  const c = await f.connect()
  const a = await c.add('reader', [])
  await using local = await dispatcher(f)
  const run = (left: number) => local.call({ connection: c.connection, agent: a.agent, tool: 'pc_code',
    args: { script: 'return 1' }, arrival: Date.now() - 5000 + left, signal: new AbortController().signal })
  earlyFailure(await run(-1), 'deadline', 128)
  assert.equal(local.workers.size, 0)
  const pending = run(5000)
  const starting = local.workers.get(a.key)!
  assert.equal(starting.state, 'starting')
  starting.child.kill()
  earlyFailure(await pending, 'worker_lost', 128)
  const cold = run(50)
  assert.equal(local.workers.get(a.key)?.state, 'starting')
  earlyFailure(await cold, 'deadline', 128)
})

test('the minimum answer budget fits shortened script errors and bare access decisions', async t => {
  const f = await engine(t, { answerBytes: 128 })
  const c = await f.connect()
  const a = await c.add('reader', [])
  earlyFailure(await a.call('pc_code', { script: 'return 1' }), 'too_large', 128)
  earlyFailure(await a.call('pc_code', {}), 'invalid', 128)
  const denied = await c.client('absent').call('pc_code', { script: 'return 1' })
  assert.deepEqual(Object.keys(denied), ['error'])
  assert.equal(denied.error.code, 'denied')
  assert.ok(Buffer.byteLength(JSON.stringify(denied)) <= 128)
  for (const answerBytes of [75, 113, 127]) {
    writeFileSync(join(f.home, 'config.json'), JSON.stringify({ limits: { answerBytes } }))
    assert.throws(config, /answerBytes/)
  }
})

test('the interpreter stops on time, memory and answer limits and leaves the same worker usable', async t => {
  const f = await engine(t, { scriptSeconds: 3 })
  const a = await (await f.connect()).add('reader', [])
  await a.ok('pc_read', read)
  const worker = a.worker()
  const large = await a.ok('pc_code', { script: 'return new ArrayBuffer(32 * 1024 * 1024).byteLength' })
  assert.equal(large.value, 32 * 1024 * 1024)
  for (const [body, expected, message] of [
    ['for (;;) {}', 'deadline'],
    ['return new ArrayBuffer(256 * 1024 * 1024)', 'memory_limit'],
    ['throw Error("out of memory in input document")', 'script_error', 'out of memory in input document'],
    ['throw Error("out of memory")', 'script_error', 'out of memory'],
    ['return new Promise(() => {})', 'script_error'],
  ]) {
    const reply = await a.call('pc_code', { script: 'await tools.pc_read({path:"test.txt"})\n' + body })
    assert.equal(reply.error?.code, expected, JSON.stringify(reply.error))
    if (message) {
      assert.equal(reply.error.message, message)
      assert.equal(reply.error.line, 2)
    }
    assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_read', code: 'ok' }])
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 49152)
    assert.equal((await a.ok('pc_code', { script: 'return 42' })).value, 42)
    assert.equal(a.worker(), worker)
  }
})

test('different scripts overlap and a clipped command wait leaves a queryable job', async t => {
  const f = await engine(t, { scriptSeconds: 2, commands: 1 })
  const a = await (await f.connect()).add('writer')
  await a.ok('pc_read', read)
  const command = { ...long('run'), waitSeconds: 100 }
  const start = Date.now()
  const held = { script: 'return await tools.pc_exec(' + JSON.stringify(command) + ')' }
  const waiting = a.call('pc_code', held)
  await until(() => !!a.worker()?.calls.values().next().value?.script?.pending.size)
  earlyFailure(await a.call('pc_code', held), 'busy', 49152)
  assert.equal((await a.ok('pc_code', { script: 'return 1' })).value, 1)
  const reply = await waiting
  assert.equal(reply.error?.code, 'deadline')
  assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_exec', op: 'run', code: 'ok', command: { status: 'running' } }])
  assert.ok(Date.now() - start < 2000)
  assert.equal((await a.ok('pc_job', { op: 'run' })).status, 'running')
  const blocked = await a.ok('pc_code', { script: 'return await tools.pc_exec(' + JSON.stringify(long('second')) + ')' })
  assert.deepEqual(receipts(blocked.calls), [{ tool: 'pc_exec', op: 'second', code: 'busy' }])
  assert.equal(blocked.value.error.code, 'busy')
  const wait = await a.call('pc_code', { script: 'return await tools.pc_job({op:"run",waitSeconds:100})' })
  assert.equal(wait.error.code, 'deadline')
  assert.deepEqual(receipts(wait.calls), [{ tool: 'pc_job', op: 'run', code: 'ok', command: { status: 'running' } }])
  const cancel = await a.ok('pc_code', { script: 'return await tools.pc_job({op:"run",cancel:true,waitSeconds:1})' })
  assert.equal(cancel.value.status, 'cancelled')
})

test('aborting after a confirmed write keeps its receipt unless access has ended', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('writer')
  await using local = await dispatcher(f)
  for (const op of ['keep', 'hide']) {
    const abort = new AbortController()
    const script = `await tools.pc_write({op:"${op}",path:"${op}",mode:"create",content:"ok"})
      for (;;) await Promise.resolve()`
    const pending = local.call({ connection: c.connection, agent: a.agent, tool: 'pc_code',
      args: { script }, arrival: Date.now(), signal: abort.signal })
    await until(() => local.workers.get(a.key)?.calls.values().next().value?.script?.effect === true)
    if (op === 'hide') await f.run('grant', 'end', c.label, a.agent)
    abort.abort()
    const reply = await pending
    assert.ok(!reply.ok)
    assert.equal(readFileSync(join(f.project, op), 'utf8'), 'ok')
    if (op === 'keep') {
      assert.equal(reply.error.code, 'deadline')
      assert.equal(reply.error.line, null)
      assert.deepEqual(receipts(reply.calls!), [{ tool: 'pc_write', op, code: 'ok' }])
    } else {
      assert.equal(reply.error.code, 'withheld')
      assert.deepEqual(Object.keys(reply), ['ok', 'error'])
    }
  }
})

test('the release check conceals receipts and values after grant end, including an earlier effect', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const db = openDatabase()
  try {
    for (const agent of ['reader', 'writer']) {
      const a = await c.add(agent)
      await a.ok('pc_read', read)
      a.worker()!.child.stdout.prependListener('data', chunk => {
        if (chunk.toString().includes('"t":"result"')) db.prepare('UPDATE grants SET ended=1 WHERE agent=?').run(agent)
      })
      const script = (agent === 'writer' ? 'await tools.pc_write({op:"x",path:"x",content:"text",mode:"create"});' : '') +
        'return await tools.pc_read({path:"test.txt"})'
      const raw = await c.rpc('tools/call', { name: 'pc_code', arguments: { agent, script } })
      assert.equal(raw.isError, true)
      const reply = JSON.parse(raw.content[0].text)
      assert.deepEqual(raw.structuredContent, reply)
      assert.equal(reply.error.code, agent === 'writer' ? 'withheld' : 'denied')
      assert.deepEqual(Object.keys(reply), ['error'])
    }
    assert.equal(readFileSync(join(f.project, 'x'), 'utf8'), 'text')
  } finally { db.close() }
})

test('call and receipt limits stop work before the next effect', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const reply = await a.call('pc_code', { script: `
    for (let i=0; i<512; ++i) await tools.pc_read({path:"test.txt"})
    await tools.pc_write({op:"last",path:"last",mode:"create",content:"unexpected"})` })
  assert.equal(reply.error.code, 'call_limit')
  assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_read', code: 'ok', count: 512 }])
  const parallel = await a.call('pc_code', { script: `
    await Promise.all([tools.pc_write({op:"first",path:"last",mode:"create",content:"unexpected"}),
      ...Array.from({length:512}, () => tools.pc_read({path:"test.txt"}))])` })
  earlyFailure(parallel, 'call_limit', 49152)
  await a.error('pc_read', { path: 'last' }, 'not_found')
  const invalid = await a.ok('pc_code', { script: `
    await tools.pc_write({op:"x".repeat(257),path:"last",mode:"create",content:"unexpected"})` })
  assert.deepEqual(receipts(invalid.calls), [{ tool: 'pc_write', code: 'invalid' }])
  const large = await a.ok('pc_code', { script: `
    return (await tools.pc_write({op:"large",path:"large",mode:"create",content:"x".repeat(1048576)})).error.code` })
  assert.equal(large.value, 'too_large')
  assert.deepEqual(receipts(large.calls), [{ tool: 'pc_write', op: 'large', code: 'too_large' }])
  await a.error('pc_read', { path: 'large' }, 'not_found')
})

test('an ok command receipt can describe a failed start, recoverable by op', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const args = { op: 'missing', program: join(f.project, 'missing.exe'), args: [] }
  const run = 'await tools.pc_exec(' + JSON.stringify(args) + ')'
  const first = await a.ok('pc_code', { script: 'return ' + run })
  assert.deepEqual(receipts(first.calls), [{ tool: 'pc_exec', op: 'missing', code: 'ok', command: { status: 'failed_to_start' } }])
  assert.equal(first.value.status, 'failed_to_start')
  const lost = await a.call('pc_code', { script: run + '\nthrow Error("after start")' })
  assert.equal(lost.error.code, 'script_error')
  assert.deepEqual(receipts(lost.calls), receipts(first.calls))
  assert.deepEqual(await a.ok('pc_job', { op: 'missing' }), first.value)
})

test('a small answer always has room for receipts, including escaped operation ids', async t => {
  const f = await engine(t, { answerBytes: 512 })
  const a = await (await f.connect()).add('writer')
  const reply = await a.call('pc_code', { script: `
    await tools.pc_write({op:"first",path:"first",mode:"create",content:"ok"})
    await tools.pc_write({op:"\\u0001".repeat(256),path:"last",mode:"create",content:"unexpected"})` })
  assert.equal(reply.error.code, 'too_large')
  assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_write', op: 'first', code: 'ok' }])
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 512)
  await a.error('pc_read', { path: 'last' }, 'not_found')
  const escaped = await a.call('pc_code', { script: 'await tools.pc_read({path:"test.txt"})\nthrow Error("\\u0001".repeat(256))' })
  assert.deepEqual(receipts(escaped.calls), [{ tool: 'pc_read', code: 'ok' }])
  assert.equal(escaped.error.code, 'script_error')
  assert.equal(escaped.error.line, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(escaped)) <= 512)
})

test('a long reason keeps its start and end, also beside much printed output', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader', [])
  const reply = await a.call('pc_code', { script: 'text("한".repeat(60000)); throw Error("first " + "가".repeat(5000) + " last")' })
  assert.equal(reply.error.code, 'script_error')
  assert.match(reply.error.message, /^first 가+\n\[3011 characters left out\]\n가+ last$/)
  assert.ok(reply.truncated && reply.scriptOutput)
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 49152)
})

test('router deadline includes earlier work and a stuck inner search', async t => {
  const f = await engine(t, { scriptSeconds: 2 })
  const a = await (await f.connect()).add('reader', [])
  await a.ok('pc_read', read)
  const reply = await a.call('pc_code', { script: 'await tools.pc_read({path:"test.txt"}); await tools.pc_grep(' + JSON.stringify(stall) + ')' })
  assert.equal(reply.error.code, 'deadline')
  assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_read', code: 'ok' }, { tool: 'pc_grep', code: 'deadline' }])
})

test('a script or a read that ran out of time is not told to repeat an op it does not have', async t => {
  const f = await engine(t, { scriptSeconds: 2 })
  const c = await f.connect(), a = await c.add('writer')
  await a.ok('pc_read', read)
  const none = 'Deadline reached. This call changed nothing.'
  assert.equal((await a.call('pc_code', { script: '// @options: {"timeout_ms":1}\nreturn 17' })).error.message, none)
  const grep = 'await tools.pc_grep(' + JSON.stringify(stall) + ')'
  assert.equal((await a.call('pc_code', { script: grep })).error.message, none)
  const changed = await a.call('pc_code', { script: 'await tools.pc_write({op:"first",path:"first",mode:"create",content:"ok"});' + grep })
  assert.deepEqual(receipts(changed.calls), [{ tool: 'pc_write', op: 'first', code: 'ok' }, { tool: 'pc_grep', code: 'deadline' }])
  assert.match(changed.error.message, /may have changed .* ops in calls .* new script/)
  await using local = await dispatcher(f)
  const past = (tool: 'pc_read' | 'pc_write', args: Record<string, unknown>) => local.call({ connection: c.connection, agent: a.agent,
    tool, args, arrival: 0, signal: new AbortController().signal }) as Promise<any>
  assert.equal((await past('pc_read', read)).error.message, none)
  assert.match((await past('pc_write', { op: 'late', path: 'late', mode: 'create', content: '' })).error.message, /Repeat the same op/)
})

test('grant end during a running script withholds a prior write even if the worker is stopped', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('writer')
  const pending = a.call('pc_code', { script: `
    await tools.pc_write({op:"first",path:"first",mode:"create",content:"ok"})
    for (;;) await Promise.resolve()` })
  await until(() => a.worker()?.calls.values().next().value?.script?.effect === true)
  await f.run('grant', 'end', c.label, 'writer')
  const reply = await pending
  assert.equal(reply.error.code, 'withheld')
  assert.deepEqual(Object.keys(reply), ['error'])
  assert.equal(readFileSync(join(f.project, 'first'), 'utf8'), 'ok')
})

test('ending access during a direct command wait gates the MCP answer and its log', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('writer')
  const pending = a.call('pc_exec', { ...long('end'), waitSeconds: 100 })
  await until(() => !!a.worker()?.calls.values().next().value?.sent)
  await until(() => !!a.worker()?.calls.values().next().value?.permit)
  assert.equal((await a.ok('pc_job', { op: 'end' })).status, 'running')
  const query = a.call('pc_job', { op: 'end', waitSeconds: 100 })
  await until(() => a.worker()?.calls.size === 2)
  const started = performance.now()
  await f.run('grant', 'end', c.label, a.agent)
  const reply = await pending
  const denied = await query
  assert.ok(performance.now() - started < 5000)
  assert.deepEqual(Object.keys(denied), ['error'])
  assert.equal(denied.error.code, 'denied')
  assert.deepEqual(Object.keys(reply), ['error'])
  assert.equal(reply.error.code, 'withheld')
  const rows = readFileSync(join(a.state, 'log.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))
  assert.equal(rows.find(row => row.tool === 'pc_exec').code, reply.error.code)
  await a.error('pc_job', { op: 'end' }, 'denied')
})

test('read slots overlap job waits and keep receipts in admission order despite out-of-order completion', async t => {
  const f = await engine(t, { scriptReads: 2 })
  const a = await (await f.connect()).add('parallel')
  await a.ok('pc_exec', long('slow'))
  const pending = a.ok('pc_code', { script: `
    return (await Promise.allSettled([
      tools.pc_job({op:"slow",waitSeconds:1}),
      tools.pc_job({op:"slow",waitSeconds:0.4}),
      tools.pc_read({path:"test.txt"}),
      tools.pc_glob({pattern:"*.txt"}),
      tools.pc_grep({pattern:"original"})
    ])).map(r => r.status)` })
  const script = () => a.worker()?.calls.values().next().value?.script
  await until(() => script()?.pending.size === 2)
  assert.equal(script()!.calls.length, 2)
  await until(() => script()?.calls[4]?.code === 'ok')
  assert.deepEqual([...script()!.pending.keys()], [0])
  const reply = await pending
  assert.deepEqual(reply.value, Array(5).fill('fulfilled'))
  assert.deepEqual(receipts(reply.calls).map(r => r.tool), ['pc_job', 'pc_job', 'pc_read', 'pc_glob', 'pc_grep'])
  assert.ok(reply.calls[0].durationMs > reply.calls[1].durationMs)
  await a.ok('pc_job', { op: 'slow', cancel: true })
})

test('parallel changes run one by one in arrival order including a failed operation', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('serial')
  const reply = await a.ok('pc_code', { script: `
    const writes = Array.from({length:12}, (_,i) => tools.pc_write({
      op:String(i), path:i < 2 ? "first" : "file"+i, mode:"create", content:String(i)
    }))
    return (await Promise.all(writes)).map(r => r.error?.code ?? "ok")` })
  assert.deepEqual(reply.value, ['ok', 'exists', ...Array(10).fill('ok')])
  assert.deepEqual(receipts(reply.calls).map(r => r.op), Array.from({ length: 12 }, (_, i) => String(i)))
  assert.equal(readFileSync(join(f.project, 'first'), 'utf8'), '0')
  await a.ok('pc_write', { op: '1', path: 'retry', mode: 'create', content: 'retry' })
})

test('pi output, exit and API discovery use the inner schemas', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('reader', [])
  const out = await a.ok('pc_code', { script: 'console.log("a",2); text({b:3}); return {content:4}' })
  assert.deepEqual(out, { calls: [], output: 'a 2\n{"b":3}', value: { content: 4 } })
  const exit = await a.ok('pc_code', { script: 'text("before"); exit(); text("after")' })
  assert.deepEqual(exit, { calls: [], output: 'before', value: null })
  const failed = await a.call('pc_code', { script: 'text("before"); throw Error("oops")' })
  assert.equal(failed.output, 'before')
  assert.equal(failed.error.code, 'script_error')
  const { tools } = await c.rpc('tools/list', {})
  const api = await a.ok('pc_code', { script: `
    return [await api(), await api("pc_exec","pc_job"), await api({query:"grep"}), ALL_TOOLS.length]` })
  assert.deepEqual(api.calls, [])
  for (const { name, description } of tools) {
    if (name === 'pc_code') continue
    assert.ok(api.value[0].includes('tools.' + name + '(args:'))
    assert.ok(api.value[0].includes(description.split('\n')[0]))
  }
  assert.doesNotMatch(api.value[0], /tools\.pc_code\(|\bagent: string/)
  assert.match(api.value[1], /program: string/)
  assert.match(api.value[1], /scriptOutput\?: string/)
  const outputHint = tools.find((tool: {name: string}) => tool.name === 'pc_job').inputSchema.properties.scriptOutput.description
  assert.match(outputHint, /scriptOutput alone first, then add cursor only/)
  assert.ok(api.value[1].includes(outputHint))
  assert.doesNotMatch(api.value[1], /Use only with cursor/i)
  assert.match(api.value[2], /pc_grep/)
  assert.equal(api.value[3], 8)
})

test('Pi discovery shows all typed inner results, compact signatures and targeted help', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('reader', [])
  const { value, calls } = await a.ok('pc_code', { script: `
    return { overview: await api(), index: await api("ilson"), info: await describeNamespace("ilson"),
      detail: await api("pc_read"), sample: await describeTool("pc_job"),
      matches: (await searchTools("search lines", {namespace:"ilson", limit:1})).map(t => t.name),
      unknown: ALL_TOOLS.filter(t => t.description.includes("Promise<unknown>")).map(t => t.name) }` })
  assert.deepEqual(calls, [])
  assert.deepEqual(value.unknown, [])
  assert.deepEqual(value.matches, ['pc_grep'])
  const fields = { pc_read: 'partialLine', pc_view: 'shown', pc_grep: 'matches', pc_glob: 'files', pc_edit: 'firstChangedLine',
    pc_write: 'createdFolders', pc_exec: 'status', pc_job: 'cancellation' }
  assert.deepEqual(value.info.tools.sort(), Object.keys(fields).sort())
  assert.match(value.info.instructions, /without agent/)
  assert.match(value.info.instructions, /readResult\(scriptOutput\)/)
  assert.ok(Buffer.byteLength(value.index) < 1000)
  assert.ok(Buffer.byteLength(value.overview) < 6700, String(Buffer.byteLength(value.overview)))
  const exec = value.overview.split('\n').find((s: string) => s.startsWith('tools.pc_exec('))
  assert.equal(exec.match(/track\?:/g)?.length, 1)
  assert.match(exec, /produces\?.*script: string.*shell:.*program: string.*args: string\[\]/)
  assert.match(exec, /interrupted\?: true/)
  assert.doesNotMatch(value.overview, /Promise<unknown>|First line \(1-based\)/)
  assert.equal(value.overview.match(/type ToolFailure =/g)?.length, 1)
  for (const [name, field] of Object.entries(fields)) {
    assert.ok(value.index.includes(name))
    const line = value.overview.split('\n').find((s: string) => s.startsWith('tools.' + name + '('))
    const result = line.split('): Promise<')[1]
    assert.ok(result.includes(field) && result.includes('error: ToolFailure'), line)
  }
  assert.match(value.detail, /First line \(1-based\).*Promise<.*nextCursor.*text: string.*entries:/)
  assert.match(value.detail, /nextCursor:null ends; else pass as cursor.*endLine < totalLines at EOF.*line boundary, offset endLine \+ 1 with version/)
  assert.match(value.sample, /Promise<[\s\S]*jobs:[\s\S]*error:/)
})

test('one script follows search pages, reads dependent lines, handles a failure and retains a small summary', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('reader', [])
  for (const name of ['a', 'b']) writeFileSync(join(f.project, name + '.ts'), 'first\nneedle ' + name + '\nlast')
  const { value, calls } = await a.ok('pc_code', { script: `
    let cursor
    const hits = []
    do {
      const page = await tools.pc_grep({glob:"*.ts", pattern:"needle",limit:1,cursor})
      if (page.error || page.incomplete) return page
      hits.push(...page.matches)
      cursor = page.nextCursor
    } while (cursor && hits.length < 10)
    const pages = await Promise.all(hits.map(({path,line}) => tools.pc_read({path,offset:line,limit:1})))
    const bad = pages.find(p => p.error)
    if (bad) return bad
    const invalid = await tools.pc_read({path:hits[0].path,offset:99})
    store("summary",pages.map(p=>p.text.trim()).sort())
    return {cursor,error:invalid.error}` })
  assert.deepEqual(receipts(calls).slice(-2), [
    { tool: 'pc_read', code: 'ok', count: 2 }, { tool: 'pc_read', code: 'invalid' },
  ])
  assert.equal(value.cursor, null)
  assert.equal(toolFailure.parse(value.error).totalLines, 3)
  assert.deepEqual((await a.ok('pc_code', { script: 'return load("summary")' })).value, ['needle a', 'needle b'])
})

test('a reader pages complete combined output after a middle cut, including escaped Unicode', async t => {
  const f = await engine(t, { answerBytes: 1024 })
  const c = await f.connect()
  const a = await c.add('reader', [])
  const b = await c.add('other', [])
  const script = 'console.log("HEAD"); text("한😀".repeat(680)); return {content:"TAIL"}'
  const reply = await a.ok('pc_code', { script })
  assert.equal(reply.truncated, true)
  assert.match(reply.output, /HEAD.*truncated.*TAIL/s)
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 1024)
  const { scriptOutput } = reply
  assert.equal((await b.ok('pc_job', { scriptOutput })).outputRemoved, true)
  await a.error('pc_job', { scriptOutput, cancel: true }, 'invalid')
  await a.error('pc_job', { scriptOutput, op: 'other' }, 'invalid')
  await a.error('pc_job', {}, 'denied')
  let cursor = 0, json = ''
  for (;;) {
    const page = await a.ok('pc_job', { scriptOutput, cursor })
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1024)
    assert.ok(page.nextCursor > cursor)
    cursor = page.nextCursor
    json += page.output
    if (!page.more) break
  }
  assert.deepEqual(JSON.parse(json), { output: 'HEAD\n' + '한😀'.repeat(680), value: { content: 'TAIL' } })
  const nested = await a.ok('pc_code', { script: `return (await tools.pc_job({scriptOutput:"${scriptOutput}"})).more` })
  assert.equal(nested.value, true)
  await f.run('grant', 'end', c.label, a.agent)
  const denied = await a.call('pc_job', { scriptOutput })
  assert.equal(denied.error.code, 'denied')
  assert.deepEqual(Object.keys(denied), ['error'])
})

test('readResult selects evidence across pages without rerunning the original change', async t => {
  const f = await engine(t, { answerBytes: 2048 })
  const c = await f.connect()
  const a = await c.add('writer')
  const b = await c.add('other', [])
  const original = await a.ok('pc_code', { script: `
    const write = await tools.pc_write({op:'once',path:'proof.txt',mode:'create',content:'ok'})
    if (write.error) throw new Error(write.error.code)
    const chunk = '한😀'.repeat(600)
    text(chunk + 'MIDDLE:42' + chunk)
    return {version:write.version}
  ` })
  assert.ok(original.truncated && original.scriptOutput && !original.output.includes('MIDDLE:42'))
  const script = 'const r=await readResult("' + original.scriptOutput + '");' +
    'return r.error ?? {marker:r.output.match(/MIDDLE:\\d+/)[0],version:r.value.version}'
  const recovered = await a.ok('pc_code', { script })
  assert.equal(recovered.value.marker, 'MIDDLE:42')
  assert.equal(recovered.value.version, (await a.ok('pc_read', { path: 'proof.txt' })).version)
  assert.ok(recovered.calls.length > 2)
  assert.ok(recovered.calls.every((r: { tool: string }) => r.tool === 'pc_job'))
  assert.equal((await b.ok('pc_code', { script })).value.code, 'not_found')
  const invalid = await a.ok('pc_code', { script: 'return await readResult()' })
  assert.equal(invalid.value.error.code, 'invalid')
  assert.deepEqual(invalid.calls, [])
})

test('readResult bounds local recovery and leaves the original handle readable', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('reader', [])
  const { scriptOutput } = await a.ok('pc_code', { script: 'return "a".repeat(530000)' })
  const reply = await a.ok('pc_code', { script: 'return await readResult("' + scriptOutput + '")' })
  assert.equal(reply.value.error.code, 'too_large')
  assert.ok(reply.calls.length <= 16)
  assert.equal((await a.ok('pc_job', { scriptOutput })).more, true)
})

test('the count and byte bounds evict old script outputs, even across restart', async t => {
  const f = await engine(t, { scriptOutputs: 2, scriptOutputBytes: 1500, scriptOutputTokens: 20 })
  const a = await (await f.connect()).add('reader', [])
  const make = (length: number) => a.ok('pc_code', { script: 'return "x".repeat(' + length + ')' })
  const files = () => readdirSync(a.state).filter(name => name.endsWith('.script'))
  const first = await make(300)
  const second = await make(300)
  assert.equal(files().length, 2)
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  assert.ok((await a.ok('pc_job', { scriptOutput: first.scriptOutput })).output)
  await make(300)
  assert.equal(files().length, 2)
  assert.equal((await a.ok('pc_job', { scriptOutput: first.scriptOutput })).outputRemoved, true)
  await make(1300)
  assert.equal((await a.ok('pc_job', { scriptOutput: second.scriptOutput })).outputRemoved, true)
  assert.equal(files().length, 1)
  assert.ok(statSync(join(a.state, files()[0]!)).size <= 1500)
  const oversized = await make(2000)
  assert.ok(oversized.truncated && oversized.outputRemoved && !oversized.scriptOutput)
})

test('a script output that cannot be saved costs no older one', async t => {
  const f = await engine(t, { scriptOutputs: 2, scriptOutputTokens: 20 })
  const a = await (await f.connect()).add('reader', [])
  const make = (fail = '') => a.ok('pc_code', { script: 'return "x".repeat(300)' + fail })
  const [first, second] = [await make(), await make()]
  // Nothing new can be made in the folder, as on a full disk. What is there can still be read and removed.
  const deny = (on: boolean) => execFileSync('icacls', [a.state, ...on ? ['/deny', '*S-1-1-0:(WD)'] : ['/remove:d', '*S-1-1-0']])
  deny(true)
  let third
  try { third = await make() } finally { deny(false) }
  assert.deepEqual([third.outputRemoved, third.scriptOutput], [true, undefined])
  for (const { scriptOutput } of [first, second]) assert.ok((await a.ok('pc_job', { scriptOutput })).output)
  assert.ok((await make()).scriptOutput)
  assert.equal((await a.ok('pc_job', { scriptOutput: first.scriptOutput })).outputRemoved, true)
})

test('pi store survives worker loss, commits on success only and stays within its grant', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one', []), b = await c.add('two', [])
  const load = { script: 'return load("x")' }
  await a.ok('pc_code', { script: 'store("x", {n:3})' })
  assert.deepEqual((await a.ok('pc_code', load)).value, { n: 3 })
  assert.equal((await b.ok('pc_code', load)).value, null)
  await a.error('pc_code', { script: 'store("x", 4); throw Error("stop")' }, 'script_error')
  await a.error('pc_code', { script: 'store("x","v".repeat(262144))' }, 'script_error')
  await a.error('pc_code', { script: 'for(let i=0;i<5;i++) store(String(i),"x".repeat(220000))' }, 'script_error')
  assert.deepEqual((await a.ok('pc_code', load)).value, { n: 3 })
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  await a.error('pc_code', { script: 'store("x", 4); throw Error("stop")' }, 'script_error')
  const next = await a.ok('pc_code', { script: 'return [load("x"), await recovery()]' })
  assert.deepEqual(next.recovery, { restarted: true, keys: 1 })
  assert.deepEqual(next.value, [{ n: 3 }, { ...next.recovery, worker: a.worker()!.incarnation }])
  assert.notEqual(a.worker()!.incarnation, worker.incarnation)
  assert.equal((await a.ok('pc_code', load)).recovery, undefined)
})

test('a new thread can detect a lost command before acting without inheriting another store', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one'), other = await c.add('two')
  const run = async (threadId: string, script: string, agent = a.agent) => {
    const r = await c.rpc('tools/call', { name: 'pc_code', arguments: { agent, script }, _meta: { threadId } })
    return JSON.parse(r.content[0].text)
  }
  const inspect = 'return [load("private"),await recovery()]'
  assert.equal((await run('A', 'store("private",42)')).recovery, undefined)
  const request = { ...long('lost'), track: [read.path], produces: ['output.txt'],
    args: ['-e', "require('fs').appendFileSync('output.txt','once');setTimeout(()=>{},30000)"] }
  const job = await a.ok('pc_exec', request)
  const output = join(f.project, 'output.txt')
  await until(() => fs.existsSync(output) && statSync(output).size === 4)
  const running = await run('live', inspect)
  assert.equal(running.value[1].unresolved, undefined)
  assert.equal(running.recovery, undefined)
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  assert.equal((await run('B', 'throw Error("stop")')).error.code, 'script_error')
  const next = await run('B', 'const r=await recovery();return [load("private"),r,r.unresolved && await tools.pc_job({review:true})]')
  assert.deepEqual(next.recovery, { restarted: false, keys: 0, unresolved: true })
  assert.equal(next.value[0], null)
  assert.deepEqual(next.value[1], { ...next.recovery, worker: a.worker()!.incarnation })
  const [lost] = next.value[2].review
  assert.deepEqual([lost.job, lost.status, lost.inputs.state, lost.outputs.state], [job.job, 'unknown', 'unknown', 'unknown'])
  assert.deepEqual(lost.outputs.files, [{ path: 'output.txt', state: 'unknown' }])
  const again = await run('B', inspect)
  assert.equal(again.recovery, undefined)
  assert.equal(again.value[1].unresolved, true)
  const prior = await run('A', inspect)
  assert.deepEqual(prior.recovery, { restarted: true, keys: 1, unresolved: true })
  assert.equal(prior.value[0], 42)
  const unrelated = await run('B', inspect, other.agent)
  assert.equal(unrelated.recovery, undefined)
  assert.equal(unrelated.value[1].unresolved, undefined)
  await a.error('pc_exec', request, 'unknown_outcome')
  assert.equal(readFileSync(output, 'utf8'), 'once')
})

test('session snapshots and restart notices are independent including missing metadata', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one', [])
  const run = async (session?: string, script = 'return load("key")') => {
    const result = await c.rpc('tools/call', { name: 'pc_code', arguments: { agent: a.agent, script },
      ...(session && { _meta: { 'openai/session': session } }) })
    assert.equal(result.isError, false)
    return JSON.parse(result.content[0].text)
  }
  const sessions = ['example-A', 'example-B', undefined]
  for (const [n, session] of sessions.entries()) {
    assert.equal((await run(session, 'const old=load("key");store("key",' + n + ');return old')).value, null)
  }
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  for (const [n, session] of sessions.entries()) {
    const reply = await run(session)
    assert.equal(reply.value, n)
    assert.deepEqual(reply.recovery, { restarted: true, keys: 1 })
    assert.equal((await run(session)).recovery, undefined)
  }
  assert.equal((await run('another')).recovery, undefined)
  const journal = new DatabaseSync(join(a.state, 'journal.db'), { readOnly: true })
  try {
    const rows = journal.prepare('SELECT scope FROM script_store').all()
    assert.equal(rows.length, 4)
    assert.ok(rows.every(r => r.scope === '' || /^[a-f0-9]{64}$/.test(String(r.scope))))
  } finally { journal.close() }
})

test('overlapping scripts of one session each keep what they stored', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const run = async (script: string) => (await a.ok('pc_code', { script })).value
  await a.ok('pc_exec', long('wait'))
  await run('store("old", 1)')
  const first = run('store("a", 1); store("old", undefined); await tools.pc_job({op:"wait",waitSeconds:10}); return load("b")')
  await until(() => [...a.worker()!.calls.values()].some(c => !!c.script?.pending.size))
  await run('store("b", 2)')
  await a.ok('pc_job', { op: 'wait', cancel: true })
  assert.equal(await first, null)
  assert.deepEqual(await run('return [load("a"), load("b"), load("old")]'), [1, 2, null])
  // Each fits on its own. Together they would pass the limit, so the later one is refused and the saved work stays usable.
  assert.equal(storeLimit, MAX_STORE_TOTAL_CHARS)
  await run('for (let i = 0; i < 4; i++) store(String(i), "x".repeat(262000))')
  await a.ok('pc_exec', long('again'))
  const later = a.call('pc_code', { script: 'store("a", "x".repeat(300)); await tools.pc_job({op:"again",waitSeconds:10})' })
  await until(() => [...a.worker()!.calls.values()].some(c => !!c.script?.pending.size))
  await run('store("b", "x".repeat(300))')
  await a.ok('pc_job', { op: 'again', cancel: true })
  assert.equal((await later).error?.code, 'too_large')
  assert.deepEqual(await run('store("b", 3); return [load("a"), load("3").length]'), [1, 262000])
})

test('a rejected write keeps the earlier snapshot, and the 32 sessions that saved last keep theirs', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one', [])
  const save = { script: 'store("x", 9)' }
  await a.ok('pc_code', { script: 'store("x", 3)' })
  const db = new DatabaseSync(join(a.state, 'journal.db'))
  try {
    db.exec("CREATE TRIGGER stop_writes BEFORE INSERT ON script_store BEGIN SELECT RAISE(ABORT, 'test'); END")
    await a.error('pc_code', save, 'busy')
    assert.equal((await a.ok('pc_code', { script:'return load("x")' })).value, 3)
    db.exec('DROP TRIGGER stop_writes')
    const insert = db.prepare("INSERT INTO script_store(scope,worker,snapshot) VALUES (?, 'other', ?)")
    for (let i = 0; i < 31; i++) insert.run(String(i), '{"n":1}')
    for (let i = 0; i < 68; i++) insert.run('empty' + i, '{}')
    assert.equal(db.prepare('SELECT count(*) AS n FROM script_store WHERE empty').get()!.n, 64)
    await a.ok('pc_code', save)
    const other = await c.rpc('tools/call', { name: 'pc_code', arguments: { agent: a.agent, ...save } })
    assert.equal(other.isError, false)
    const saved = db.prepare('SELECT scope FROM script_store WHERE NOT empty ORDER BY rowid').all().map(r => String(r.scope))
    assert.equal(saved.length, 32)
    assert.equal(saved[0], '1')
    assert.equal((await a.ok('pc_code', { script:'return load("x")' })).value, 9)
  } finally { db.close() }
})

test('a held result releases neither stored data nor output when the grant ends', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one', [])
  await a.ok('pc_code', { script: 'store("x","private")' })
  const db = openDatabase()
  try {
    a.worker()!.child.stdout.prependListener('data', chunk => {
      if (chunk.toString().includes('"t":"result"')) db.prepare('UPDATE grants SET ended=1 WHERE agent=?').run(a.agent)
    })
    const reply = await a.call('pc_code', { script: 'text(load("x").repeat(12000)); store("x", 4); return load("x")' })
    assert.deepEqual(Object.keys(reply), ['error'])
    assert.equal(reply.error.code, 'denied')
    await a.error('pc_code', { script: 'return load("x")' }, 'denied')
    const journal = new DatabaseSync(join(a.state, 'journal.db'), { readOnly: true })
    try {
      assert.equal(journal.prepare('SELECT snapshot FROM script_store').get()!.snapshot, '{"x":"private"}')
    } finally { journal.close() }
  } finally { db.close() }
})

test('revocation after store commit withholds the result and reports a possible change', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('one', [])
  await a.ok('pc_code', { script: 'store("x", 3)' })
  const db = openDatabase()
  try {
    a.worker()!.child.stdout.prependListener('data', chunk => {
      if (chunk.toString().includes('"t":"stored"')) db.prepare('UPDATE grants SET ended=1 WHERE agent=?').run(a.agent)
    })
    const reply = await a.call('pc_code', { script: 'store("x", 4); return 4' })
    assert.deepEqual(Object.keys(reply), ['error'])
    assert.equal(reply.error.code, 'withheld')
    const journal = new DatabaseSync(join(a.state, 'journal.db'), { readOnly: true })
    try {
      assert.equal(journal.prepare('SELECT snapshot FROM script_store').get()!.snapshot, '{"x":4}')
    } finally { journal.close() }
  } finally { db.close() }
})

test('first-line options are parsed by pi and bounded by the engine', async t => {
  const f = await engine(t, { scriptOutputTokens: 16 })
  const a = await (await f.connect()).add('one', [])
  for (const script of ['\n// @options: {}\nreturn 1', '// @options: {"x":1}\nreturn 1',
    '// @options: {"timeout_ms":0}\nreturn 1', '// @options: {"max_output_tokens":-1}\nreturn 1']) {
    earlyFailure(await a.call('pc_code', { script }), 'invalid', 49152)
  }
  const run = (n: number) => a.ok('pc_code', { script: `// @options: {"max_output_tokens":${n}}\nreturn "x".repeat(200)` })
  assert.equal((await run(0)).output, '…[truncated]…')
  assert.equal((await run(5)).output.length, 20 + '…[truncated]…'.length)
  assert.equal((await run(1000000)).output.length, 64 + '…[truncated]…'.length)
  const error = await a.call('pc_code', { script: '// @options: {}\nthrow Error("bad")' })
  assert.equal(error.error.line, 2)
  await a.error('pc_code', { script: '// @options: {"timeout_ms":400}\nfor(;;){}' }, 'deadline')
})

test('the script deadline starts at arrival, can rise above 100 seconds and stops below 125', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('reader', [])
  await using local = await dispatcher(f)
  const run = (elapsed: number, script: string) => local.call({ connection: c.connection, agent: a.agent,
    tool: 'pc_code', args: { script }, arrival: Date.now() - elapsed, signal: new AbortController().signal })
  earlyFailure(await run(100001, 'return 1'), 'deadline', 49152)
  const raised = '// @options: {"timeout_ms":500000}\n'
  earlyFailure(await run(115001, raised + 'return 1'), 'deadline', 49152)
  assert.ok((await run(110000, raised + 'return 1')).ok)
  const result = await run(114100, raised + 'await tools.pc_read({path:"test.txt"}); for(;;){}')
  assert.ok(!result.ok)
  assert.equal(result.error.code, 'deadline')
  assert.deepEqual(receipts(result.calls!), [{ tool: 'pc_read', code: 'ok' }])
})

test('global script slots wait in order within the deadline, then answer busy', async t => {
  const f = await engine(t, { scriptsOnPC: 1 })
  const c = await f.connect()
  const a = await c.add('one'), b = await c.add('two', []), d = await (await f.connect()).add('three', [])
  await Promise.all([a.ok('pc_exec', long('wait')), b.ok('pc_read', read), d.ok('pc_read', read)])
  const hold = a.ok('pc_code', { script: 'await tools.pc_job({op:"wait",waitSeconds:10})' })
  await until(() => !!a.worker()?.calls.values().next().value?.script?.pending.size)
  const waiting = b.ok('pc_code', { script: 'return 42' })
  await until(() => !!b.worker()?.calls.size)
  assert.equal(b.worker()!.calls.values().next().value!.sent, false)
  earlyFailure(await d.call('pc_code', { script: '// @options: {"timeout_ms":300}\nreturn 1' }), 'busy', 49152)
  await a.ok('pc_job', { op: 'wait', cancel: true })
  await hold
  assert.equal((await waiting).value, 42)
})

test('a worker loss snapshots every pending read and logs each admission once', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('parallel')
  await a.ok('pc_exec', long('slow'))
  const pending = a.call('pc_code', { script: `
    await tools.pc_read({path:"test.txt"})
    await Promise.all(Array.from({length:12}, () => tools.pc_job({op:"slow", waitSeconds:20})))` })
  await until(() => a.worker()?.calls.values().next().value?.script?.pending.size === 8)
  a.worker()!.child.kill()
  const reply = await pending
  assert.equal(reply.error.code, 'worker_lost')
  assert.deepEqual(receipts(reply.calls), [{ tool: 'pc_read', code: 'ok' },
    ...Array(8).fill({ tool: 'pc_job', op: 'slow', code: 'worker_lost' })])
  const rows = readFileSync(join(a.state, 'log.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))
  assert.equal(rows.filter(row => row.fromScript).length, 9)
})

test('a larger configured answer allows a higher token request, with receipts still bounded', async t => {
  const f = await engine(t, { answerBytes: 80000 })
  const a = await (await f.connect()).add('reader', [])
  const script = 'await tools.pc_read({path:"test.txt"}); return "x".repeat(64000)'
  const small = await a.ok('pc_code', { script })
  assert.equal(small.truncated, true)
  const large = await a.ok('pc_code', { script: '// @options: {"max_output_tokens":18000}\n' + script })
  assert.equal(large.value.length, 64000)
  assert.deepEqual(receipts(large.calls), [{ tool: 'pc_read', code: 'ok' }])
})

test('pi store round trips __proto__ alongside ordinary keys and handles deletion', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader', [])
  const load = 'return [load("__proto__"),load("plain")]'
  const run = async (script: string) => (await a.ok('pc_code', { script })).value
  assert.deepEqual(await run('store("__proto__",42); store("plain",21); ' + load), [42, 21])
  assert.deepEqual(await run(load), [42, 21])
  await run('store("__proto__", {n:1})')
  assert.deepEqual(await run(load), [{ n: 1 }, 21])
  await run('store("__proto__", undefined)')
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  assert.deepEqual(await run(load), [null, 21])
})

test('only stack frames supply script error lines, even for multiline messages', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader', [])
  for (const [script, line] of [
    ['throw Error("problem in codemode.js:23")', 1],
    ['throw Error("problem\\n    at fake (codemode.js:23:1)")', 1],
    ['const e=Error("codemode.js:23"); e.stack=""; throw e', null],
    ['throw "codemode.js:23"', null],
    ['\nconst = 1', 2],
  ] as const) {
    const reply = await a.call('pc_code', { script })
    assert.equal(reply.error.code, 'script_error')
    assert.equal(reply.error.line, line, script)
  }
})

test('identical overlapping scripts get busy while a direct join and later retry append once', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const { version: base } = await a.ok('pc_read', read)
  const args = { ...read, base, content: '!', mode: 'append', op: 'once' }
  const body = { script: 'return await tools.pc_write(' + JSON.stringify(args) + ')' }
  const stdin = a.worker()!.child.stdin
  const write = stdin.write.bind(stdin)
  let permit = ''
  t.mock.method(stdin, 'write', (line: string) => {
    if (JSON.parse(line).t !== 'permit') return write(line)
    permit = line
    return true
  })
  const owner = a.ok('pc_code', body)
  await until(() => !!permit)
  earlyFailure(await a.call('pc_code', body), 'busy', 49152)
  const joiner = a.ok('pc_write', args)
  await until(() => a.worker()?.calls.size === 2)
  write(permit)
  const { value } = await owner
  assert.deepEqual(await joiner, value)
  assert.deepEqual((await a.ok('pc_code', body)).value, { ...value, earlierRun: true })
  assert.equal(readFileSync(join(f.project, read.path), 'utf8'), 'original!')
})

test('grant end with joined waits denies the attempts without settling the shared command', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('writer')
  const args = { ...long('shared'), waitSeconds: 20 }
  const owner = a.call('pc_exec', args)
  await until(() => !!a.worker()?.calls.values().next().value?.permit)
  const direct = a.call('pc_exec', args)
  const script = a.call('pc_code', { script: 'return await tools.pc_exec(' + JSON.stringify(args) + ')' })
  await until(() => a.worker()?.calls.size === 3 && [...a.worker()!.calls.values()].some(x => x.script?.pending.size))
  assert.equal((await a.ok('pc_job', { op: args.op })).status, 'running')
  await f.run('grant', 'end', c.label, a.agent)
  for (const [reply, code] of [[await owner, 'withheld'], [await direct, 'denied'], [await script, 'denied']] as const) {
    assert.deepEqual(Object.keys(reply), ['error'])
    assert.equal(reply.error.code, code)
  }
})

test('same-length script damage and records without a digest refuse paging', async t => {
  const f = await engine(t, { answerBytes: 512 })
  const a = await (await f.connect()).add('reader', [])
  const { scriptOutput } = await a.ok('pc_code', { script: 'return "😀".repeat(200)' })
  const path = join(a.state, scriptOutput + '.script')
  const original = readFileSync(path)
  const first = await a.ok('pc_job', { scriptOutput })
  assert.equal(first.more, true)
  truncateSync(path, 11)
  truncateSync(path, original.length)
  fs.utimesSync(path, 1, 1)
  const refused = async (cursor: number) => {
    const page = await a.ok('pc_job', { scriptOutput, cursor })
    assert.deepEqual(page, { scriptOutput, outputError: 'Cannot verify saved output', outputTruncated: true })
  }
  await refused(first.nextCursor)
  a.worker()!.child.kill()
  await until(() => !a.worker())
  await refused(0)
  writeFileSync(path, original)
  assert.deepEqual(await a.ok('pc_job', { scriptOutput }), first)
  writeFileSync(path + '.bytes', String(original.length))
  await refused(0)
})

test('failed script eviction keeps the previous answer readable', async t => {
  const f = await engine(t, { answerBytes: 512, scriptOutputs: 1 })
  const a = await (await f.connect()).add('reader', [])
  const args = { script: 'return "a".repeat(600)' }
  const { scriptOutput } = await a.ok('pc_code', args)
  const path = join(a.state, scriptOutput + '.script')
  const hold = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      '$f=[IO.File]::Open($env:TEST_FILE,"Open","Read","Read"); [Console]::WriteLine("held"); [Console]::ReadLine(); $f.Close()'],
    { windowsHide: true, env: { ...process.env, TEST_FILE: path } })
  const closed = once(hold, 'close')
  try {
    await once(hold.stdout, 'data')
    assert.equal((await a.ok('pc_code', args)).outputRemoved, true)
  } finally { hold.stdin.end('\n'); await closed }
  const first = await a.ok('pc_job', { scriptOutput })
  assert.equal(first.more, true)
  const last = await a.ok('pc_job', { scriptOutput, cursor: first.nextCursor })
  assert.deepEqual(JSON.parse(first.output + last.output), { value: 'a'.repeat(600) })
})

test('shortened saved script JSON refuses paging even after worker restart', async t => {
  const f = await engine(t, { answerBytes: 512, scriptOutputs: 1 })
  const a = await (await f.connect()).add('reader', [])
  const args = { script: 'return "😀".repeat(200)' }
  const { scriptOutput } = await a.ok('pc_code', args)
  const path = join(a.state, scriptOutput + '.script')
  assert.equal(statSync(path).size, 812)
  a.worker()!.child.kill()
  await until(() => !a.worker())
  assert.equal((await a.ok('pc_job', { scriptOutput })).more, true)
  await a.error('pc_job', { scriptOutput, cursor: 11 }, 'invalid')
  truncateSync(path, 11)
  for (const cursor of [0, 11]) {
    const page = await a.ok('pc_job', { scriptOutput, cursor })
    assert.ok(page.outputError, JSON.stringify(page))
    assert.equal(page.output, undefined)
    assert.equal(page.more, undefined)
    a.worker()!.child.kill()
    await until(() => !a.worker())
  }
  await a.ok('pc_code', args)
  assert.equal(readdirSync(a.state).some(name => name.startsWith(scriptOutput)), false)
  assert.equal((await a.ok('pc_job', { scriptOutput })).outputRemoved, true)
})

test('one recovering audit caller appends at most one generation before yielding', async t => {
  const f = await engine(t, { logBytes: 4096 })
  const c = await f.connect()
  const a = await c.add('reader', [])
  await using local = await dispatcher(f)
  const send = (n: number) => local.call({ connection: c.connection, agent: a.agent, tool: 'pc_read',
    args: { path: '한'.repeat(40) + '-' + n }, arrival: Date.now(), signal: new AbortController().signal })
  await send(0)
  const path = join(a.state, 'log.jsonl')
  const append = fs.appendFileSync
  let blocked = true, writes = 0, burst = 0, peak = 0
  const trace = t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof append>) => {
    if (args[0] === path) {
      if (blocked) throw Error('held')
      if (!burst) queueMicrotask(() => { burst = 0 })
      peak = Math.max(peak, ++burst)
      writes++
    }
    append(...args)
  })
  syncBuiltinESMExports()
  try {
    for (let i = 1; i <= 140; i++) await send(i)
    blocked = false
    await send(141)
    await until(() => readFileSync(path, 'utf8').includes('-141"'))
    const rows = ['.2', '.1', ''].flatMap(suffix => readFileSync(path + suffix, 'utf8').trim().split('\n').map(s => JSON.parse(s)))
    assert.ok(rows.at(-3).path.endsWith('-128'))
    assert.equal(rows.at(-2).lostRows, 12)
    assert.ok(rows.at(-1).path.endsWith('-141'))
    assert.equal(peak, 1)
    assert.ok(writes < 30)
  } finally { trace.mock.restore(); syncBuiltinESMExports() }
})

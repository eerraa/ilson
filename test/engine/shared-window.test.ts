import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { prepare, registration } from '../../src/catalog.ts'
import { hash } from '../../src/worker/protocol.ts'
import { engine, full, until } from './fixture.ts'

// Unlike separate named grants, the windows of a cloud conversation share one grant and engine worker.
test('19 peers finish mixed work while one of 20 windows on a single connection waits for a command', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const server = join(f.root, 'local-stdio')
  mkdirSync(server)
  const { json, digest } = await prepare({ mcp: [{ namespace: 'bench', summary: 'Local fixture',
    command: process.execPath, args: [join(import.meta.dirname, '../mcp-stdio.fixture.mjs'), 'synthetic-stdio', 'ok'],
    cwd: server, isolatedHome: true, tools: ['read-text'] }] })
  const manifest = join(f.root, 'reviewed.json')
  writeFileSync(manifest, json)
  await f.run(...registration(c.connection, 'bench', manifest, digest))
  const a = await c.add('shared', [...full, '--catalog', 'bench'])

  async function call(window: number, name: string, args: object) {
    const r = await c.rpc('tools/call', { name, arguments: { agent: a.agent, ...args },
      _meta: { 'openai/session': 'one-conversation', windowId: 'worker-' + window + ':0' } })
    const result = JSON.parse(r.content[0].text)
    assert.ok(!r.isError, name + ': ' + JSON.stringify(result))
    return result
  }
  for (let i = 1; i < 20; i++) {
    const dir = join(f.project, 'w' + i)
    mkdirSync(dir)
    writeFileSync(join(dir, 'note.txt'), 'before\n')
  }
  // Completion is signalled by the test, not a sleep or a timing threshold.
  const blocker = await call(0, 'pc_exec', { op: 'wait', program: process.execPath, waitSeconds: 0, timeoutSeconds: 30,
    args: ['-e', "const t=setInterval(()=>{if(require('node:fs').existsSync('release'))clearInterval(t)},25)"] })
  assert.equal(blocker.status, 'running')
  const waiting = call(0, 'pc_job', { job: blocker.job, waitSeconds: 30 })
  try {
    await until(() => !!a.worker() && [...a.worker()!.calls.values()].some(v => v.tool === 'pc_job' && v.sent))
    const others = await Promise.allSettled(Array.from({ length: 19 }, async (_, n) => {
      const i = n + 1, dir = 'w' + i, path = dir + '/note.txt', op = 'call-' + i
      if (i <= 5) assert.equal((await call(i, 'pc_read', { path })).text, 'before\n')
      else if (i <= 9) assert.equal((await call(i, 'pc_edit', { path, op, base: hash('before\n'),
        edits: [{ old: 'before', new: 'after' }] })).version, hash('after\n'))
      else if (i <= 12) assert.equal((await call(i, 'pc_glob', { path: dir, pattern: '*.txt' })).files.length, 1)
      else if (i <= 15) assert.equal((await call(i, 'pc_grep', { path: dir, pattern: 'before' })).matches.length, 1)
      else if (i <= 17) {
        const code = i === 16 ? 0 : 7
        assert.equal((await call(i, 'pc_exec', { op, program: process.execPath, args: ['-e', 'process.exit(' + code + ')'] })).code, code)
      } else {
        const r = await call(i, 'pc_code', { script: 'return await tools.mcp__bench__read_text(' +
          JSON.stringify({ op, input: { label: op } }) + ')' })
        assert.equal(r.value.value, 'value\n' + op)
      }
    }))
    for (const result of others) if (result.status === 'rejected') throw result.reason
    assert.equal(f.workers.size, 1)
  } finally {
    writeFileSync(join(f.project, 'release'), '')
    assert.equal((await waiting).code, 0)
  }
})

test('what many workers append to one file at the same moment is all there, once, whichever connection they use', async t => {
  const f = await engine(t)
  const agents = [await (await f.connect()).add('one'), await (await f.connect()).add('two')]
  const path = 'notes.md', file = join(f.project, path), lines = Array.from({ length: 16 }, (_, i) => 'line ' + i + '\n')
  writeFileSync(file, '')
  const add = (i: number) => agents[i % 2]!.ok('pc_write', { path, mode: 'append', op: 'add-' + i, content: lines[i]! })
  // Each of them twice, as after a lost reply.
  const answers = await Promise.all([...lines.keys(), ...lines.keys()].map(add))
  const text = readFileSync(file, 'utf8')
  assert.deepEqual(text.match(/.*\n/g)!.sort(), [...lines].sort())
  // Every answer names the file as it was with that line at its end.
  const versions = text.match(/.*\n/g)!.map((_, i, all) => hash(all.slice(0, i + 1).join('')))
  assert.deepEqual([...new Set(answers.map(a => a.version))].sort(), versions.sort())
  assert.deepEqual(await add(0), { version: answers[0]!.version, earlierRun: true })
  assert.equal(readFileSync(file, 'utf8'), text)
})

test('identical scripts from different windows run separately; the same window cannot replay in flight', async t => {
  const f = await engine(t)
  const c = await f.connect(), a = await c.add('shared')
  async function run(windowId: string | undefined, script: string) {
    const r = await c.rpc('tools/call', { name:'pc_code', arguments:{agent:a.agent, script},
      _meta:windowId === undefined ? {} : {'openai/session':'shared-conversation', windowId} })
    return JSON.parse(r.content[0].text)
  }
  await run('left:0', 'store("window","left")')
  await run('right:0', 'store("window","right")')
  const script = 'return load("window")'
  const stdin = a.worker()!.child.stdin, write = stdin.write.bind(stdin)
  let held = ''
  t.mock.method(stdin, 'write', (line: string) => {
    if (!held && JSON.parse(line).t === 'call') { held = line; return true }
    return write(line)
  })
  const first = run('left:0', script)
  await until(() => !!held)
  let second
  try {
    assert.equal((await run('left:1', script)).error?.code, 'busy')
    // Lost metadata is not evidence that a retry came from a different window.
    assert.equal((await run(undefined, script)).error?.code, 'busy')
    second = await run('right:0', script)
  } finally { write(held) }
  assert.equal((await first).value, 'left')
  assert.equal(second.error?.code, undefined)
  assert.equal(second.value, 'right')
})

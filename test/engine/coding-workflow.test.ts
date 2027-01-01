import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
import { hash } from '../../src/worker/protocol.ts'
import { engine } from './fixture.ts'

test('a later mismatch can be caught before the first write in pc_code', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  const lib = 'export const sum = (a, b) => a + b\n'
  const main = "import { sum } from './lib.mjs'  \nconsole.log(sum(2, 3))\n"
  writeFileSync(join(f.project, 'lib.mjs'), lib)
  writeFileSync(join(f.project, 'main.mjs'), main)
  const plan = [
    { path: 'lib.mjs', op: 'export', edits: [{ old: 'sum', new: 'total' }] },
    { path: 'main.mjs', op: 'import', edits: [{ old: main.replace('  \n', '\n'), new: main.replaceAll('sum', 'total') }] },
  ]
  const rename = () => a.ok('pc_code', { script: `
    const plan = ${JSON.stringify(plan)}
    for (const p of plan) {
      p.base = (await tools.pc_read({path:p.path})).version
      const r = await tools.pc_edit({...p, check:true})
      if (!r.checked) return r
    }
    for (const p of plan) {
      const r = await tools.pc_edit(p)
      if (r.error) return r
    }
    return 'applied'` })
  const stopped = await rename()
  assert.equal(stopped.value.error.code, 'invalid')
  assert.match(stopped.value.error.message, /0 matches/)
  assert.equal(readFileSync(join(f.project, 'lib.mjs'), 'utf8'), lib)
  assert.equal(readFileSync(join(f.project, 'main.mjs'), 'utf8'), main)
  plan[1]!.edits[0]!.old = main
  assert.equal((await rename()).value, 'applied')
  assert.equal(readFileSync(join(f.project, 'main.mjs'), 'utf8'), main.replaceAll('sum', 'total'))
  const result = await a.ok('pc_exec', { op: 'run', program: process.execPath, args: ['main.mjs'] })
  assert.equal(result.code, 0)
  assert.equal(result.output.trim(), '5')
})

test('edit checks require write access, reserve no op and cannot replace version checks', async t => {
  const f = await engine(t, { answerBytes: 128 })
  const c = await f.connect()
  const a = await c.add('author'), reader = await c.add('reviewer', [])
  const path = 'test.txt', source = '\uFEFFone\r\ntwo\r\n'
  writeFileSync(join(f.project, path), source)
  // A full read receipt does not fit in 128 bytes. Use the known fixture bytes.
  const base = hash(source)
  const args = { path, op: 'rename', base, edits: [{ old: 'two\n', new: 'TWO\n' }] }
  const probe = { ...args, check: true }
  await reader.error('pc_edit', probe, 'denied')
  await a.error('pc_edit', { ...probe, exact: true }, 'invalid')
  await a.error('pc_edit', { ...probe, edits: [...probe.edits, ...probe.edits] }, 'invalid')
  const checked = await a.ok('pc_edit', probe)
  assert.deepEqual(fileOutputs.pc_edit.parse(checked), { checked: true, replacements: 1, firstChangedLine: 2 })
  assert.equal(readFileSync(join(f.project, path), 'utf8'), source)
  writeFileSync(join(f.project, path), source + 'other')
  await a.error('pc_edit', probe, 'changed')
  await a.error('pc_edit', args, 'changed')
  assert.equal(readFileSync(join(f.project, path), 'utf8'), source + 'other')
  writeFileSync(join(f.project, path), source)
  const applied = await a.ok('pc_edit', args)
  assert.deepEqual(applied, { version: hash(source.replace('two', 'TWO')), truncated: true })
  const replayed = await a.ok('pc_edit', { ...args, check: false })
  assert.deepEqual(replayed, { ...applied, earlierRun: true })
  assert.ok(Buffer.byteLength(JSON.stringify(replayed)) <= 128)
  await a.error('pc_edit', probe, 'invalid')
  assert.equal(readFileSync(join(f.project, path), 'utf8'), source.replace('two', 'TWO'))
})

test('resume a failed interface migration after worker loss without replaying the build', async t => {
  const f = await engine(t, { answerBytes: 2048 })
  const rights = ['--write', '--commands', 'named']
  const c = await f.connect(rights)
  await f.run('program', 'set', c.connection, 'check', '--', process.execPath, 'check.mjs')
  const a = await c.add('author', [...rights, '--program', 'check'])
  const put = (file: string, source: string) => writeFileSync(join(f.project, file), source)
  put('measure.mjs', 'export const measure = text => text.length\n')
  put('empty.mjs', 'import {measure} from "./measure.mjs"\nexport const empty = s => measure(s) === 0\n')
  put('check.mjs', [
    'import {appendFileSync} from "node:fs"',
    'import {measure} from "./measure.mjs"',
    'import {empty} from "./empty.mjs"',
    'appendFileSync("runs", "x")',
    'await new Promise(done => setTimeout(done, 250))',
    'console.log("count", measure("abc").length === 3)',
    'if (measure("abc").length !== 3) process.exitCode = 1',
    'if (!empty("") || empty("abc")) {',
    '  console.log("🧪".repeat(1200))',
    '  console.log("empty regression")',
    '  process.exitCode = 1',
    '} else console.log("empty ok")',
  ].join('\n'))
  const hits = await a.ok('pc_grep', { pattern: 'measure', glob: '*.mjs' })
  assert.equal(hits.stopReason, 'end')
  assert.deepEqual([...new Set(hits.matches.map((m: {path: string}) => m.path))].sort(),
    ['check.mjs', 'empty.mjs', 'measure.mjs'])
  const edit = async (path: string, old: string, replacement: string) => {
    const { version } = await a.ok('pc_read', { path })
    return a.ok('pc_edit', { path, op: path, base: version, edits: [{ old, new: replacement }] })
  }
  await edit('measure.mjs', 'text.length', '({length: text.length})')
  const start = { program: 'check', args: [], op: 'partial', waitSeconds: 0 }
  const first = await a.ok('pc_exec', start)
  assert.equal(first.status, 'running')
  const failed = await a.ok('pc_job', { op: start.op, waitSeconds: 10 })
  assert.equal(failed.job, first.job)
  assert.equal(failed.status, 'exited')
  assert.equal(failed.code, 1)
  assert.equal(failed.more, true)
  await a.ok('pc_code', { script: 'store("resume", {op:"partial", cursor:' + failed.nextCursor + '})' })
  const worker = a.worker()!
  worker.child.kill()
  await worker.closed
  const resume = await a.ok('pc_code', { script: 'return load("resume")' })
  assert.equal(resume.recovery.restarted, true)
  assert.deepEqual(resume.value, { op: start.op, cursor: failed.nextCursor })
  let page = failed, output = page.output
  while (page.more) {
    const cursor = page.nextCursor
    page = await a.ok('pc_job', { op: resume.value.op, cursor })
    assert.equal(page.job, first.job)
    assert.ok(page.nextCursor > cursor && page.nextCursor <= failed.totalBytes)
    output += page.output
  }
  assert.equal(output, 'count true\n' + '🧪'.repeat(1200) + '\nempty regression\n')
  await edit('empty.mjs', 'measure(s)', 'measure(s).length')
  // An old op must never verify a new revision, even when the arguments are the same.
  const replay = await a.ok('pc_exec', start)
  assert.equal(replay.job, first.job)
  assert.equal(replay.code, 1)
  const passed = await a.ok('pc_exec', { ...start, op: 'complete', waitSeconds: 10 })
  assert.notEqual(passed.job, first.job)
  assert.equal(passed.status, 'exited')
  assert.equal(passed.code, 0)
  assert.equal(passed.more, false)
  assert.equal(passed.output, 'count true\nempty ok\n')
  assert.equal(readFileSync(join(f.project, 'runs'), 'utf8'), 'xx')
})

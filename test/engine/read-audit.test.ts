import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { size } from '../../src/worker/protocol.ts'
import { engine } from './fixture.ts'

const log = (state: string) => readFileSync(join(state, 'log.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))

test('file ranges stay in local audit rows, including reads inside a script', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader')
  const path = 'test.txt', first = 'private-한글\r\n', second = '😀\\\t"secret"\n'
  const bytes = Buffer.byteLength(first + second)
  writeFileSync(join(f.project, path), first + second)
  const page = await a.ok('pc_read', { path, offset: 1, limit: 1, lineNumbers: true })
  assert.equal(page.text, '1: ' + first)
  const script = `const path = "test.txt"
    const page = await tools.pc_read({path, cursor:${JSON.stringify(page.nextCursor)}, limit:1})
    const eof = await tools.pc_read({path, offset:3})
    return {page, eof}`
  const result = await a.ok('pc_code', { script })
  assert.equal(result.calls[0].count, 2)
  assert.equal(result.value.page.text, second)
  assert.equal(result.value.eof.text, '')
  await a.ok('pc_read', { path: '.' })
  await a.error('pc_read', { path, offset: 4 }, 'invalid')
  const rows = log(a.state)
  const [start, rest, eof, outer, folder, failed] = rows
  assert.deepEqual(rows.map(r => r.tool), ['pc_read', 'pc_read', 'pc_read', 'pc_code', 'pc_read', 'pc_read'])
  assert.deepEqual([start.path, start.offset, start.limit, start.next, start.code], [path, 1, 1, undefined, 'ok'])
  assert.deepEqual([rest.path, rest.offset, rest.limit, rest.next, rest.fromScript], [path, undefined, 1, true, true])
  assert.equal(start.caller, rest.caller)
  assert.equal(start.connection, rest.connection)
  const { key, revision } = start.file
  assert.match(key, /^[a-f0-9]{16}$/)
  assert.match(revision, /^[a-f0-9]{16}$/)
  const shared = { kind: 'page', key, revision, bytes, totalLines: 3, answerBytes: 49152 }
  assert.deepEqual(start.file, { ...shared, line: 1, lines: 1, startByte: 0, endByte: Buffer.byteLength(first),
    numbered: true, stop: 'lines' })
  assert.deepEqual(rest.file, { ...shared, line: 2, lines: 1, startByte: Buffer.byteLength(first), endByte: bytes, stop: 'end' })
  assert.deepEqual(eof.file, { ...shared, line: 3, lines: 0, startByte: bytes, endByte: bytes, stop: 'end' })
  assert.deepEqual(folder.file, { kind: 'folder' })
  assert.equal(failed.file, undefined)
  assert.equal(outer.file, undefined)
  for (const secret of ['private-', 'secret', '😀', page.version, page.nextCursor, f.project])
    assert.equal(JSON.stringify(rows).includes(secret), false)
  for (const privateField of [key, revision, 'fileAudit', 'startByte', 'answerBytes'])
    assert.equal(JSON.stringify({ page, result }).includes(privateField), false)
  await a.ok('pc_read', { path: path.toUpperCase() })
  const again = log(a.state).at(-1).file
  assert.deepEqual([again.key, again.revision], [key, revision])
})

test('byte cuts use source positions at line boundaries and inside numbered UTF-8 lines', async t => {
  const answerBytes = 768
  const f = await engine(t, { answerBytes })
  const a = await (await f.connect([])).add('reader', [])
  const path = 'test.txt', version = '0'.repeat(64)
  const overhead = size({ version, line: 1, totalLines: 2, endLine: 2, partialLine: false,
    nextCursor: version + ':99999999:99999999', text: '' })
  const first = 'a'.repeat(answerBytes - overhead - 2) + '\n'
  writeFileSync(join(f.project, path), first + '😀'.repeat(800))
  const one = await a.ok('pc_read', { path })
  assert.equal(one.text, first)
  assert.equal(one.partialLine, undefined)
  const two = await a.ok('pc_read', { path, cursor: one.nextCursor, lineNumbers: true, limit: 1 })
  const three = await a.ok('pc_read', { path, cursor: two.nextCursor, lineNumbers: true })
  assert.ok(two.partialLine && three.partialLine)
  const [x, y, z] = log(a.state).map(r => r.file)
  assert.deepEqual([x.stop, x.endByte, x.partialLine, x.answerBytes], ['bytes', first.length, undefined, answerBytes])
  assert.deepEqual([y.stop, y.startByte, y.endByte, y.partialLine, y.line, y.lines],
    ['bytes', first.length, first.length + Buffer.byteLength(two.text.slice(3)), true, 2, 1])
  assert.deepEqual([z.startByte, z.endByte, z.line, z.lines], [y.endByte, y.endByte + Buffer.byteLength(three.text), 2, 1])
})

test('only real publications identify the writer, including nested writes and direct edits', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  const b = await (await f.connect([])).add('reader', [])
  const path = 'sub/file.txt', args = { path, op: 'make', mode: 'create', content: 'first secret' }
  const created = await a.ok('pc_code', { script: `return await tools.pc_write(${JSON.stringify(args)})` })
  const before = await b.ok('pc_read', { path: 'sub\\file.txt' })
  const edit = { path, op: 'change', base: before.version, edits: [{ old: 'first', new: 'other' }] }
  await a.ok('pc_edit', { ...edit, check: true })
  const changed = await a.ok('pc_edit', edit)
  const replay = await a.ok('pc_code', { script: `return await tools.pc_edit(${JSON.stringify(edit)})` })
  assert.equal(replay.value.earlierRun, true)
  await b.ok('pc_read', { path })
  const [make, , check, publish, again] = log(a.state)
  const [first, last] = log(b.state)
  const { key, revision } = first.file
  assert.deepEqual(make.file, { kind: 'write', key, revision })
  assert.deepEqual(publish.file, { kind: 'write', key, revision: last.file.revision })
  assert.notEqual(last.file.revision, revision)
  assert.equal(first.file.bytes, last.file.bytes)
  assert.equal(check.check, true)
  assert.equal(check.file, undefined)
  assert.equal(again.file, undefined)
  assert.equal(JSON.stringify([created, changed, replay]).includes(key), false)
  assert.doesNotMatch(JSON.stringify(log(a.state)), /first secret|other secret/)
})

test('the default line cap is distinct from an explicit page size and from empty EOF', async t => {
  const f = await engine(t)
  const a = await (await f.connect([])).add('reader', [])
  const path = 'test.txt'
  writeFileSync(join(f.project, path), 'x\n'.repeat(2001))
  for (const limit of [undefined, 2000, 3000]) await a.ok('pc_read', { path, limit })
  writeFileSync(join(f.project, path), '')
  await a.ok('pc_read', { path })
  const rows = log(a.state)
  assert.deepEqual(rows.map(r => [r.limit, r.file.stop, r.file.lines, r.file.endByte]), [
    [undefined, 'lines', 2000, 4000], [2000, 'lines', 2000, 4000], [3000, 'lines', 2000, 4000],
    [undefined, 'end', 0, 0],
  ])
})

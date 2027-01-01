import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { z } from 'zod'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
import { hash } from '../../src/worker/protocol.ts'
import { node } from '../worker/fixture.ts'
import { engine } from './fixture.ts'

// Direct MCP edits omit request-derived normalized and false flags. The
// preflight and the two limited receipts still have their inner schemas.
const [checked, detail, partial, compact] = fileOutputs.pc_edit.options
const flag = z.literal(true).optional()
const directEdit = z.union([checked, detail.omit({ normalized: true }).extend({ bomPreserved: flag, truncated: flag }), partial, compact])

function png(width: number, height: number, fill = 128) {
  function chunk(name: string, bytes: Buffer) {
    const frame = Buffer.alloc(bytes.length + 12)
    frame.writeUInt32BE(bytes.length)
    frame.write(name, 4)
    bytes.copy(frame, 8)
    frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.length - 4)
    return frame
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const pixels = Buffer.alloc((width * 3 + 1) * height, fill)
  for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

test('pc_edit and pc_write report invalidated passing tracked checks and builds live without polluting the journal', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('author')
  writeFileSync(join(f.project, 'a.txt'), 'v1\n')
  writeFileSync(join(f.project, 'other.txt'), 'keep\n')
  const initialEdit = await a.ok('pc_edit', { path: 'a.txt', op: 'e0', base: hash('v1\n'), edits: [{ old: 'v1', new: 'v2' }] })
  directEdit.parse(initialEdit)
  assert.equal(initialEdit.staleJobs, undefined)

  const missing = (await a.call('pc_exec', { ...node('missing', 'void 0'), track: ['none.txt'] })).error
  assert.match(missing.message, /^none\.txt: .*by absolute path, from the root or from cwd$/)
  const failCheck = await a.ok('pc_exec', { ...node('fail', 'process.exit(1)'), track: ['a.txt'] })
  assert.equal(failCheck.code, 1)
  const build = await a.ok('pc_exec', {
    ...node('build1', "require('node:fs').copyFileSync('a.txt','dist.txt')"),
    track: ['a.txt'], produces: ['dist.txt'],
  })
  assert.equal(build.code, 0)
  const check = await a.ok('pc_exec', { ...node('check1', 'void 0'), track: ['a.txt', 'other.txt'] })
  assert.equal(check.code, 0)

  const preflight = await a.ok('pc_edit', {
    path: 'a.txt', op: 'e1', base: hash('v2\n'), check: true, edits: [{ old: 'v2', new: 'v3' }],
  })
  directEdit.parse(preflight)
  assert.equal(preflight.staleJobs, undefined)

  const edited = await a.ok('pc_edit', {
    path: 'a.txt', op: 'e1', base: hash('v2\n'), edits: [{ old: 'v2', new: 'v3' }],
  })
  directEdit.parse(edited)
  assert.deepEqual(edited.staleJobs, ['check1', 'build1'])

  const db = new DatabaseSync(join(a.state, 'journal.db'), { readOnly: true })
  try {
    const row = db.prepare('SELECT outcome FROM operations WHERE op=?').get('e1')
    assert.doesNotMatch(String(row!.outcome), /staleJobs|check1|build1/)
  } finally { db.close() }

  // Unrelated file edit does not inherit staleJobs from a.txt's build.
  const unrelated = await a.ok('pc_write', { op: 'w-unrel', mode: 'create', path: 'brand-new.txt', content: 'hi' })
  fileOutputs.pc_write.parse(unrelated)
  assert.equal(unrelated.staleJobs, undefined)

  // Re-running passing check and build supersedes staleJobs on replay.
  await a.ok('pc_exec', {
    ...node('build2', "require('node:fs').copyFileSync('a.txt','dist.txt')"),
    track: ['a.txt'], produces: ['dist.txt'],
  })
  await a.ok('pc_exec', { ...node('check2', 'void 0'), track: ['a.txt', 'other.txt'] })
  const replayed = await a.ok('pc_edit', {
    path: 'a.txt', op: 'e1', base: hash('v2\n'), edits: [{ old: 'v2', new: 'v3' }],
  })
  assert.equal(replayed.staleJobs, undefined)

  // pc_write replace reports newly invalidated passing check.
  const replaced = await a.ok('pc_write', { op: 'w1', mode: 'replace', path: 'other.txt', base: hash('keep\n'), content: 'changed\n' })
  fileOutputs.pc_write.parse(replaced)
  assert.deepEqual(replaced.staleJobs, ['check2'])
})

test('staleJobs omits cleanly when answerBytes is too tight for extra metadata', async t => {
  const f = await engine(t, { answerBytes: 180 })
  const a = await (await f.connect()).add('author')
  writeFileSync(join(f.project, 'a.txt'), 'one\n')
  await a.ok('pc_exec', { ...node('check-' + 'x'.repeat(80), 'void 0'), track: ['a.txt'] })
  const edited = await a.ok('pc_edit', { path: 'a.txt', op: 'e1', base: hash('one\n'), edits: [{ old: 'one', new: 'two' }] })
  directEdit.parse(edited)
  assert.equal(edited.version, hash('two\n'))
  assert.equal(edited.staleJobs, undefined)
})

test('pc_code reports image dimensions, sha256 and per-scope repeated views without polluting on failure', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('viewer', [])
  const p1 = png(24, 16, 100)
  const p2 = png(32, 20, 200)
  const draw = (buf: Buffer) => 'image("data:image/png;base64,' + buf.toString('base64') + '");'
  const call = (script: string, meta: object = { threadId: 't1' }) =>
    c.rpc('tools/call', { name: 'pc_code', arguments: { agent: a.agent, script }, _meta: meta })

  // Failed script does not record the image as previously seen.
  const failed = await call(draw(p1) + 'throw Error("boom")')
  assert.equal(failed.isError, true)

  const first = await call(draw(p1) + draw(p1))
  assert.equal(first.isError, false)
  const body1 = JSON.parse(first.content[0].text)
  assert.deepEqual(body1.images, [
    { width: 24, height: 16, sha256: hash(p1) },
    { width: 24, height: 16, sha256: hash(p1), repeated: true },
  ])

  const second = await call(draw(p1) + draw(p2))
  const body2 = JSON.parse(second.content[0].text)
  assert.deepEqual(body2.images, [
    { width: 24, height: 16, sha256: hash(p1), repeated: true },
    { width: 32, height: 20, sha256: hash(p2) },
  ])

  // Separate thread scope gets a fresh observation baseline.
  const other = await call(draw(p1), { threadId: 't2' })
  const bodyOther = JSON.parse(other.content[0].text)
  assert.deepEqual(bodyOther.images, [
    { width: 24, height: 16, sha256: hash(p1) },
  ])
})

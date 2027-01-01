import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import { tools } from '../../src/tools.ts'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
import { jobOutputs } from '../../src/worker/job-outputs.ts'
import { engine } from './fixture.ts'

test('file schemas describe actual inner calls including folders, pages, edits and EOF', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('files')
  const { value } = await a.ok('pc_code', { script: `
    const path = 'docs/notes.txt'
    const created = await tools.pc_write({path,op:"create",mode:"create",content:"first\\nsecond\\n"})
    const edited = await tools.pc_edit({path,op:"edit",base:created.version,edits:[{old:"second",new:"last"}]})
    const first = await tools.pc_read({path,limit:1})
    const query = {pattern:"*.txt",limit:2}
    const page = await tools.pc_glob(query)
    return {created,edited,first,folder:await tools.pc_read({path:"."}),
      rest:await tools.pc_read({path,cursor:first.nextCursor}),eof:await tools.pc_read({path,offset:3}),
      page,next:await tools.pc_glob({...query,cursor:page.nextCursor}),
      grep:await tools.pc_grep({path,pattern:"last",context:1})}
  ` })
  fileOutputs.pc_write.parse(value.created)
  assert.equal(value.created.createdFolders.length, 1)
  fileOutputs.pc_edit.parse(value.edited)
  assert.equal(value.edited.firstChangedLine, 2)
  assert.match(value.edited.diff, /\+last/)
  for (const page of [value.first, value.rest, value.folder, value.eof]) fileOutputs.pc_read.parse(page)
  assert.equal(value.first.text + value.rest.text, 'first\nlast\n')
  assert.equal(value.rest.nextCursor, null)
  assert.deepEqual([value.rest.endLine, value.rest.totalLines, value.rest.partialLine], [2, 3, false])
  assert.equal(value.eof.text, '')
  assert.ok(value.folder.entries.some((entry: { kind: string }) => entry.kind === 'directory'))
  assert.equal(fileOutputs.pc_glob.parse(value.page).stopReason, 'limit')
  assert.equal(fileOutputs.pc_glob.parse(value.next).stopReason, 'end')
  assert.deepEqual(fileOutputs.pc_grep.parse(value.grep).matches[0]?.before, ['first'])
})

test('pc_code names the fields its inner calls really return', () => {
  const told = /Returns: (.+?)\. Only mcp__/.exec(tools.find(tool => tool.name === 'pc_code')!.description)![1]!
  const outputs: Record<string, z.ZodType> = { ...fileOutputs, ...jobOutputs }
  const shapes = told.split(/, (?=pc_)/)
  assert.deepEqual(shapes.map(shape => shape.split(' ')[0]), ['pc_read', 'pc_grep', 'pc_glob', 'pc_exec'])
  for (const shape of shapes) {
    const real = JSON.stringify(z.toJSONSchema(outputs[shape.split(' ')[0]!]!))
    for (const field of shape.match(/\w+(?=[,}:])/g)!) assert.ok(real.includes(`"${field}":{`), shape + ': ' + field)
  }
})

test('search and read schemas cover clipped lines and incomplete results', async t => {
  const f = await engine(t, { answerBytes: 1024 })
  const a = await (await f.connect([])).add('files', [])
  const path = 'large.txt'
  writeFileSync(join(f.project, path), 'x'.repeat(8192) + '\nneedle' + 'a'.repeat(8192) + '\nend')
  const page = await a.ok('pc_read', { path })
  fileOutputs.pc_read.parse(page)
  assert.equal(page.partialLine, true)
  assert.ok(page.nextCursor)
  const hit = fileOutputs.pc_grep.parse(await a.ok('pc_grep', { path, pattern: 'needle', context: 1 })).matches[0]!
  assert.equal(hit.contextTruncated, true)
  assert.equal(hit.truncated, true)
  writeFileSync(join(f.project, 'skipped.txt'), 'x'.repeat(1024 * 1024 + 1) + '\n')
  writeFileSync(join(f.project, 'binary.txt'), '\0')
  const skipped = fileOutputs.pc_grep.parse(await a.ok('pc_grep', { pattern: 'absent' }))
  assert.equal(skipped.incomplete, true)
  assert.deepEqual(skipped.skippedLines, [{ path: 'skipped.txt', line: 1 }])
  assert.ok(!('linesCut' in skipped))
  assert.deepEqual(skipped.nonText, ['binary.txt'])
})

for (const answerBytes of [128, 160, 512]) {
  test('publication receipts fit file schemas at ' + answerBytes + ' bytes', async t => {
    const f = await engine(t, { answerBytes })
    const a = await (await f.connect()).add('files')
    const path = 'x'.repeat(85) + '/notes.txt'
    const create = { op: 'create', mode: 'create', path, content: 'before' }
    const created = fileOutputs.pc_write.parse(await a.ok('pc_write', create))
    if (answerBytes === 128) assert.ok('truncated' in created && created.truncated)
    const createdReplay = fileOutputs.pc_write.parse(await a.ok('pc_write', create))
    assert.equal(createdReplay.earlierRun, true)
    assert.equal(createdReplay.version, created.version)
    assert.ok(!created.earlierRun && Buffer.byteLength(JSON.stringify(createdReplay)) <= answerBytes)
    const edit = { path, op: 'edit', base: created.version, edits: [{ old: 'before', new: 'y'.repeat(1000) }] }
    const edited = await a.ok('pc_edit', edit)
    const replayed = await a.ok('pc_edit', edit)
    assert.deepEqual(replayed, { ...edited, earlierRun: true })
    for (const receipt of [edited, replayed]) assert.ok(Buffer.byteLength(JSON.stringify(receipt)) <= answerBytes)
    assert.equal(readFileSync(join(f.project, path), 'utf8'), 'y'.repeat(1000))
    assert.match(edited.version, /^[0-9a-f]{64}$/)
    assert.equal(edited.truncated, true)
    assert.deepEqual(Object.keys(edited).sort(), ['version', 'truncated',
      ...(answerBytes >= 160 ? ['replacements', 'firstChangedLine'] : []), ...(answerBytes >= 512 ? ['diff'] : [])].sort())
    if (answerBytes >= 160) assert.deepEqual([edited.replacements, edited.firstChangedLine], [1, 1])
    if (answerBytes >= 512) assert.equal(typeof edited.diff, 'string')
  })
}

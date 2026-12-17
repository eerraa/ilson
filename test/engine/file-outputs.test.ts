import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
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
    fileOutputs.pc_write.parse(await a.ok('pc_write', create))
    const edited = fileOutputs.pc_edit.parse(await a.ok('pc_edit', {
      path, op: 'edit', base: created.version, edits: [{ old: 'before', new: 'y'.repeat(1000) }],
    }))
    assert.ok('version' in edited)
    assert.equal(edited.truncated, true)
    assert.equal('replacements' in edited, answerBytes >= 160)
    assert.equal('diff' in edited, answerBytes >= 512)
  })
}

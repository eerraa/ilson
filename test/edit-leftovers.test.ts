// An edit writes a temporary file beside its target. A worker that ends meanwhile cannot remove it, so the next one does.
import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from './worker/fixture.ts'

test('the next worker removes what an interrupted edit left in the project', async t => {
  const f = fixture(t), w = await f.start()
  writeFileSync(join(f.root, 'a.txt'), 'one\n')
  const { version } = await w.ok('pc_read', { path: 'a.txt' })
  w.controls.permit = () => { void w.stop(); return undefined }
  await w.error('pc_edit', { path: 'a.txt', op: 'edit', base: version, edits: [{ old: 'one', new: 'two' }] }, 'lost')
  const next = await f.start()
  assert.equal((await next.ok('pc_read', { path: 'a.txt' })).text, 'one\n')
  assert.deepEqual(readdirSync(f.root), ['a.txt'])
})

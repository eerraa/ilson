// "Start at zero" is what pc_job itself says about the output of a job, and a client that fills in every argument sends 0 too.
// For the lists of pc_job it means their first page as well.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, node } from './worker/fixture.ts'

for (const [name, list] of Object.entries({ jobs: {}, review: { review: true }, edits: { edits: true } })) {
  test('cursor 0 is the first page of the list of ' + name, async t => {
    const f = fixture(t), w = await f.start({ commands: 'all' })
    const { job } = await w.ok('pc_exec', { ...node('build', 'console.log(1)'), waitSeconds: 10 })
    await w.ok('pc_write', { path: 'new.txt', op: 'new', mode: 'create', content: 'one\n' })
    assert.equal((await w.ok('pc_job', { job, cursor: 0 })).output, '1\n')
    const page = await w.ok('pc_job', list)
    assert.equal(page[name].length, 1)
    assert.deepEqual(await w.ok('pc_job', { ...list, cursor: 0 }), page)
  })
}

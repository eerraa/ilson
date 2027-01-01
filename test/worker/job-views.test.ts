import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call, schemas, size } from '../../src/worker/protocol.ts'
import { fixture } from './fixture.ts'

// No command or worker process: exercise the parsed selectors against an empty journal.
for (const write of [false, true]) test('job views keep distinct validation and refusal order, write=' + write, async t => {
  const config = fixture(t).configuration({ write, commands: 'none' })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const query = (args: object) => jobs.query(schemas.pc_job.parse(args), new Call(1, Date.now() + 5000))
    const scriptOutput = randomUUID()
    for (const extra of [{ job: 'other' }, { waitSeconds: 1 }, { cancel: true }, { cursor: '9007199254740992' }]) {
      await assert.rejects(query({ review: true, op: 'op', ...extra }), { code: 'invalid' })
      await assert.rejects(query({ scriptOutput, ...extra }), { code: 'invalid' })
      await assert.rejects(query({ edits: true, ...extra }), { code: write ? 'invalid' : 'denied' })
    }
    await assert.rejects(query({ review: true, edits: true }), { code: 'invalid' })
    for (const one of [{ op: 'op' }, { job: 'job' }]) {
      await assert.rejects(query({ review: true, ...one }), { code: write ? 'not_found' : 'denied' })
      await assert.rejects(query({ review: true, ...one, cursor: 1 }), { code: 'invalid' })
    }
    await assert.rejects(query({ scriptOutput, op: 'op' }), { code: 'invalid' })
    await assert.rejects(query({ cursor: '9007199254740992' }), { code: 'denied' })
    assert.deepEqual(await query({ scriptOutput, cursor: '0' }), { scriptOutput, outputRemoved: true })
    if (write) {
      assert.deepEqual(await query({ review: true, cursor: '0' }), { review: [], nextCursor: null })
      assert.deepEqual(await query({ edits: true, op: 'op' }), { edits: [], nextCursor: null })
      await assert.rejects(query({ edits: true, op: 'op', cursor: 0 }), { code: 'invalid' })
    } else {
      await assert.rejects(query({ review: true }), { code: 'denied' })
    }
  } finally { journal.db.close() }
})

test('a page of edits holds whatever really fits into the answer', t => {
  const journal = new Journal(fixture(t).configuration())
  const save = (op: string) => {
    journal.reserve(op, 'fingerprint', undefined, undefined, undefined, op + '.txt')
    journal.finish(op, { version: 'version' })
  }
  try {
    save('가나다')
    for (const op of [undefined, '가나다']) {
      const page = journal.edits(49152, undefined, op)
      assert.deepEqual(journal.edits(size(page), undefined, op), page)
      assert.throws(() => journal.edits(size(page) - 1, undefined, op), { code: 'too_large' })
    }
    save('second')
    save('third')
    const all = journal.edits(49152)
    assert.deepEqual(journal.edits(size(all)), all)
    // One byte less leaves the last one to another page, which this one names within its own size.
    const two = journal.edits(size(all) - 1)
    assert.deepEqual([two.edits.length, two.nextCursor], [2, 2])
    assert.deepEqual(journal.edits(size(two)), two)
    assert.equal(journal.edits(size(two) - 1).edits.length, 1)
  } finally { journal.db.close() }
})

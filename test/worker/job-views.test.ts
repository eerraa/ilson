import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call, schemas } from '../../src/worker/protocol.ts'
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
      await assert.rejects(query({ review: true, ...extra }), { code: 'invalid' })
      await assert.rejects(query({ scriptOutput, ...extra }), { code: 'invalid' })
      await assert.rejects(query({ edits: true, ...extra }), { code: write ? 'invalid' : 'denied' })
    }
    await assert.rejects(query({ review: true, edits: true }), { code: 'invalid' })
    await assert.rejects(query({ review: true, op: 'op' }), { code: 'invalid' })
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

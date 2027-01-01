import assert from 'node:assert/strict'
import test from 'node:test'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call, schemas, size } from '../../src/worker/protocol.ts'
import { fixture } from './fixture.ts'

const call = () => new Call(1, Date.now() + 5000)

// Count SQLite projections, not wall time. The last 1,001 jobs straddle
// the five-digit cursor boundary and include the page's lookahead row.
test('job lists read only through the lookahead and skip replay fingerprints', async t => {
  const config = fixture(t).configuration({ commands: 'all' })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const { db } = journal
    let reads = 0, fingerprints = 0
    db.function('read_outcome', value => { reads++; return value })
    db.function('read_fingerprint', value => { fingerprints++; return value })
    db.exec(`
      WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO operations(rowid, op, fingerprint, incarnation, job, outcome)
      SELECT 9999+i, 'op'||i, 'f', 'old', 'j'||i, json_object('job','j'||i,'status','exited','code',0,
        'totalBytes',1,'keptBytes',1,'droppedBytes',0,'elapsedSeconds',1,'timeoutSeconds',2) FROM n ORDER BY i;
      ALTER TABLE operations RENAME TO history;
      CREATE TEMP VIEW operations AS SELECT rowid AS rowid, op, read_fingerprint(fingerprint) AS fingerprint,
        incarnation, job, shell, shellVersion, read_outcome(outcome) AS outcome FROM history;
    `)
    const rows = Array.from({ length: 1001 }, (_, i) => ({
      job: 'j' + (1000 - i), status: 'exited', code: 0, totalBytes: 1, keptBytes: 1,
      droppedBytes: 0, elapsedSeconds: 1, timeoutSeconds: 2, op: 'op' + (1000 - i),
    }))
    const list = (cursor = 11000) => {
      reads = 0
      return jobs.query(schemas.pc_job.parse({ cursor }), call())
    }
    assert.deepEqual(await list(10009), { jobs: rows.slice(-10), nextCursor: null })
    assert.equal(reads, 10)
    const partial = await list()
    assert.ok('jobs' in partial && Array.isArray(partial.jobs))
    const n = partial.jobs.length
    assert.ok(n > 1 && n < 1000)
    assert.deepEqual(partial, { jobs: rows.slice(0, n), nextCursor: 11000 - n })
    assert.equal(reads, n + 1)

    config.limits.answerBytes = size({ jobs: [rows[0]], nextCursor: 10999 })
    assert.deepEqual(await list(), { jobs: [rows[0]], nextCursor: 10999 })
    assert.equal(reads, 2)
    const full = { jobs: rows.slice(0, 1000), nextCursor: 10000 }
    config.limits.answerBytes = size(full)
    assert.deepEqual(await list(), full)
    assert.equal(reads, 1001)
    assert.deepEqual(await list(10000), { jobs: rows.slice(-1), nextCursor: null })
    config.limits.answerBytes--
    assert.deepEqual(await list(), { jobs: rows.slice(0, 999), nextCursor: 10001 })
    assert.equal(fingerprints, 0)
  } finally { journal.db.close() }
})

for (const change of ['reserve', 'release']) test('history cursor survives ' + change + ' ahead of the next page', async t => {
  const config = fixture(t).configuration({ commands: 'all' }), journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    for (const key of ['C', 'B', 'A']) journal.reserve(key, 'f', key)
    const list = (cursor?: number) => jobs.query(schemas.pc_job.parse({ cursor }), call())
    config.limits.answerBytes = size({ jobs: [{ job: 'A', status: 'unknown', op: 'A' }], nextCursor: null })
    const first = await list()
    assert.ok('jobs' in first && Array.isArray(first.jobs) && typeof first.nextCursor === 'number')
    assert.deepEqual(first.jobs.map(row => row.op), ['A'])
    if (change === 'reserve') journal.reserve('D', 'f', 'D')
    else journal.release('A')
    config.limits.answerBytes = 4096
    const next = await list(first.nextCursor)
    assert.ok('jobs' in next && Array.isArray(next.jobs))
    assert.deepEqual(next.jobs.map(row => row.op), ['B', 'C'])
    assert.equal(next.nextCursor, null)
  } finally { journal.db.close() }
})

test('listing keeps recorded and interrupted jobs distinct and never changes replay', async t => {
  const config = fixture(t).configuration({ commands: 'all' })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const list = (cursor?: number) => jobs.query(schemas.pc_job.parse({ cursor }), call())
    journal.reserve('shell', 'f', 's', 'powershell', '7')
    journal.finish('shell', { job: 's', status: 'exited', code: 7, ringBytes: 8 })
    journal.reserve('edit', 'f', undefined, undefined, undefined, 'not-listed')
    const saved = { job: 'j', status: 'unknown', ringBytes: 5 }
    journal.reserve('recorded', 'f', 'j')
    journal.finish('recorded', saved)
    const first = { job: 'lost', status: 'unknown', op: '한"😀\n'.repeat(10) }
    journal.reserve(first.op, 'f', first.job)
    journal.db.exec("UPDATE operations SET incarnation='old'")
    const rest = [{ job: 'j', status: 'unknown', op: 'recorded' },
      { job: 's', status: 'exited', code: 7, shell: 'powershell', shellVersion: '7', op: 'shell' }]
    assert.deepEqual(await list(), { jobs: [{ ...first, interrupted: true }, ...rest], nextCursor: null })
    config.limits.answerBytes = size({ jobs: [first], nextCursor: null })
    assert.deepEqual(await list(), { jobs: [first], nextCursor: 4 })
    config.limits.answerBytes--
    await assert.rejects(list(), { code: 'too_large', job: first.job, nextCursor: 4 })
    config.limits.answerBytes = size({ jobs: rest, nextCursor: null })
    assert.deepEqual(await list(4), { jobs: rest, nextCursor: null })
    assert.deepEqual(journal.result(journal.get('op', 'recorded')!), saved)
  } finally { journal.db.close() }
})

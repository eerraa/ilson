import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { afterBuild, beforeBuild, compareInputs, inputReceipt, trackInputs } from '../../src/worker/inputs.ts'
import { Jobs } from '../../src/worker/jobs.ts'
import { Journal } from '../../src/worker/journal.ts'
import { Call, hash, schemas, size } from '../../src/worker/protocol.ts'
import { fixture } from './fixture.ts'

const call = () => new Call(1, Date.now() + 5000)
const done = (job: string) => ({ job, status: 'exited', code: 0 })

// Seed the journal directly: no commands, launcher, or timing assertions.
test('reuse a synchronous lookup and producer records, never the producer file observation', async t => {
  const config = fixture(t).configuration({ commands: 'all' })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const set = (path: string, text: string) => writeFileSync(join(config.root, path), text)
    set('src', 'old')
    set('extra', 'extra')
    const sources = trackInputs(config, ['src', 'extra'], call(), journal)
    const before = beforeBuild(config, ['artifact'], call())
    set('artifact', 'out')
    journal.reserve('build', 'f', 'b')
    journal.finish('build', done('b'), compareInputs(config, sources), afterBuild(config, before))
    const inputs = compareInputs(config, trackInputs(config, ['artifact'], call(), journal))
    for (const id of ['one', 'two']) {
      journal.reserve(id, 'f', id)
      journal.finish(id, done(id), inputs)
    }

    const get = journal.get.bind(journal)
    let reads = 0
    journal.get = (key, value) => { reads++; return get(key, value) }
    await jobs.query(schemas.pc_job.parse({ op: 'build' }), call())
    assert.equal(reads, 1)

    const review = call()
    let checks = 0
    const check = review.check.bind(review)
    review.check = () => {
      check()
      if (++checks === 2) set('src', 'new')
    }
    const page = jobs.review(undefined, review)
    assert.equal(reads, 2) // only one additional lookup for both checks
    const clean = { state: 'match', files: [{ path: 'artifact', version: hash('out'), state: 'match' }] }
    assert.deepEqual(page.review[0]!.inputs, clean)
    assert.deepEqual(page.review[1]!.inputs, { ...clean, buildWarning: 'changed' })
    assert.deepEqual(jobs.review(undefined, call()).review[0]!.inputs, { ...clean, buildWarning: 'changed' })
    assert.equal(reads, 3)
    const budget = { bytes: 11 }
    assert.equal(inputReceipt(config, inputs, budget, journal).buildWarning, 'changed')
    assert.equal(budget.bytes, 0) // out + new + extra, even after a decisive mismatch

    const first = { ...done('two'), op: 'two' }
    config.limits.answerBytes = 128
    const list = (cursor: number) => jobs.query(schemas.pc_job.parse({ cursor }), call())
    assert.deepEqual(await list(0), { jobs: [first], nextCursor: 1 })
    assert.deepEqual(await list(1), { jobs: [{ ...done('one'), op: 'one' }], nextCursor: 2 })
  } finally { journal.db.close() }
})

test('edits reuse passing-check history until a tracked check passes or another writer changes it', t => {
  const config = fixture(t).configuration({ commands: 'all' })
  const j = new Journal(config)
  const other = new DatabaseSync(join(config.stateDir, 'journal.db'))
  try {
    const prepare = j.db.prepare.bind(j.db)
    let scans = 0
    t.mock.method(j.db, 'prepare', (sql: string) => {
      const stmt = prepare(sql)
      if (sql.includes('FROM operations') && sql.includes("json_extract(outcome,'$.code')")) {
        const all = stmt.all.bind(stmt)
        t.mock.method(stmt, 'all', (...args: Parameters<typeof all>) => { scans++; return all(...args) })
      }
      return stmt
    })
    const read = () => j.recentPassingTracked().map(r => r.op)
    j.reserve('first', 'f', '1')
    j.finish('first', done('1'), [])
    j.reserve('late', 'f', '2')
    j.recordStart('late', [])
    j.reserve('third', 'f', '3')
    j.finish('third', done('3'), [])
    assert.deepEqual(read(), ['third', 'first'])
    j.reserve('edit', 'f', undefined, undefined, undefined, 'note')
    j.finish('edit', { version: 'changed' })
    assert.deepEqual(read(), ['third', 'first'])
    assert.equal(scans, 1)

    j.reserve('failed', 'f', '4')
    j.finish('failed', { ...done('4'), code: 7 }, [])
    assert.deepEqual(read(), ['third', 'first'])
    assert.equal(scans, 1) // a failed check cannot enter the passing set

    j.finish('late', done('2'), [])
    assert.deepEqual(read(), ['third', 'late', 'first']) // reservation order, not finish order
    other.prepare('UPDATE operations SET outcome=? WHERE op=?').run(JSON.stringify({ status: 'exited', code: 1 }), 'third')
    assert.deepEqual(read(), ['late', 'first'])
    assert.equal(scans, 3)

    // Caching does not redefine the existing SQL predicate for stored JSON.
    j.reserve('json-code', 'f', '5')
    j.finish('json-code', { ...done('5'), code: false }, [])
    assert.deepEqual(read(), ['json-code', 'late', 'first']) // json_extract(false) is 0

    // Oversize metadata is still served in full, but never pinned in the idle worker.
    const large = JSON.stringify(Array.from({ length: 40 }, () => ({ path: 'a'.repeat(2000) })))
    other.prepare('UPDATE operations SET tracked=? WHERE op=?').run(large, 'first')
    assert.equal(j.recentPassingTracked().at(-1)?.tracked, large)
    assert.equal(j.recentPassingTracked().at(-1)?.tracked, large)
    assert.equal(scans, 6)
  } finally { other.close(); j.db.close() }
})

test('review preserves the null-output threshold, UTF-8 edit costs and five-digit cursor reserve', t => {
  const config = fixture(t).configuration({ commands: 'all' })
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const path = '한.txt'
    writeFileSync(join(config.root, path), 'current')
    const tracked = compareInputs(config, trackInputs(config, [path], call(), journal))
    journal.reserve('check', 'f', 'a')
    journal.finish('check', done('a'), tracked)
    journal.db.exec('UPDATE operations SET rowid=10000')
    const full = jobs.review(undefined, call()).review[0]!
    config.limits.answerBytes = size({ review: [{ ...full, outputs: null }], nextCursor: 10000 })
    assert.deepEqual(jobs.review(undefined, call()).review, [full])
    config.limits.answerBytes--
    assert.deepEqual(jobs.review(undefined, call()).review[0]!.inputs, { state: 'match', buildWarning: undefined })

    const edit = { op: '한"😀', path, status: 'saved', version: hash('old'), current: 'changed' }
    journal.reserve(edit.op, 'f', undefined, undefined, undefined, path)
    journal.finish(edit.op, { version: edit.version })
    config.limits.answerBytes = size({ review: [edit, full], nextCursor: 10000 })
    assert.deepEqual(jobs.review(undefined, call()), { review: [edit, full], nextCursor: null })
    config.limits.answerBytes--
    assert.deepEqual(jobs.review(undefined, call()), { review: [edit], nextCursor: 10001 })
    assert.deepEqual(jobs.review(10001, call()), { review: [full], nextCursor: null })
  } finally { journal.db.close() }
})

test('job output fits exactly at the JSON byte boundary for controls, Unicode and malformed bytes', t => {
  const config = fixture(t).configuration()
  const journal = new Journal(config)
  try {
    const jobs = new Jobs(config, journal)
    const data = Buffer.concat([Buffer.from(Array.from({ length: 128 }, (_, i) => i)),
      Buffer.from('é한😀\u2028\u2029'), Buffer.of(0xff, 0x80)])
    writeFileSync(join(config.stateDir, 'a.out'), data)
    const full = { ...done('a'), output: data.toString(), nextCursor: data.length, more: false }
    config.limits.answerBytes = size(full)
    assert.deepEqual(jobs.output(done('a'), 0), full)
    config.limits.answerBytes--
    const page = jobs.output(done('a'), 0)
    assert.ok('more' in page && page.more)
    assert.ok(size(page) <= config.limits.answerBytes)
    assert.ok('tail' in page && typeof page.tail === 'string' && page.tail.endsWith('\uFFFD\uFFFD'))
  } finally { journal.db.close() }
})

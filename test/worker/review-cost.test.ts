import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
    const list = (cursor?: number) => jobs.query(schemas.pc_job.parse({ cursor }), call())
    const listed = await list()
    assert.ok('jobs' in listed && typeof listed.nextCursor === 'number')
    assert.deepEqual(listed.jobs, [first])
    const next = await list(listed.nextCursor)
    assert.ok('jobs' in next && typeof next.nextCursor === 'number' && next.nextCursor < listed.nextCursor)
    assert.deepEqual(next.jobs, [{ ...done('one'), op: 'one' }])
    assert.deepEqual(await list(next.nextCursor), { jobs: [{ ...done('b'), op: 'build' }], nextCursor: null })
  } finally { journal.db.close() }
})

test('an edit finds the last passing checks by their own index, in the order they were started', t => {
  const config = fixture(t).configuration({ commands: 'all' })
  const j = new Journal(config)
  try {
    const read = () => j.recentPassingTracked().map(r => r.op)
    j.reserve('first', 'f', '1')
    j.finish('first', done('1'), [])
    j.reserve('late', 'f', '2')
    j.recordStart('late', [])
    j.reserve('third', 'f', '3')
    j.finish('third', done('3'), [])
    j.reserve('failed', 'f', '4')
    j.finish('failed', { ...done('4'), code: 7 }, [])
    j.reserve('untracked', 'f', '5')
    j.finish('untracked', done('5'))
    j.reserve('edit', 'f', undefined, undefined, undefined, 'note')
    j.finish('edit', { version: 'changed' })
    assert.deepEqual(read(), ['third', 'first'])
    j.finish('late', done('2'), [])
    assert.deepEqual(read(), ['third', 'late', 'first'])

    // However many other commands ran since. The plan tells, not the time on a busy PC.
    const prepare = j.db.prepare.bind(j.db)
    const used: string[] = []
    t.mock.method(j.db, 'prepare', (sql: string) => { used.push(sql); return prepare(sql) })
    read()
    const plan = prepare('EXPLAIN QUERY PLAN ' + used).all().map(r => String(r.detail))
    assert.deepEqual(plan.map(line => /^SEARCH operations USING INDEX passing_history /.test(line)), [true], plan.join('; '))
  } finally { j.db.close() }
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

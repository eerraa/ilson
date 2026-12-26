import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { chmodSync, copyFileSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { rotateGrant } from '../../src/core/grant-life.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { hash, openDatabase, random, sweep, transaction } from '../../src/state.ts'
import { hash as sha256 } from '../../src/worker/protocol.ts'
import { inventoryRows } from '../../src/inventory.ts'
import { bindManagedRun, digest, lockAcceptanceInTx, managedWrite, reconcileManagedBindings, unbindManagedRun } from '../../src/harness/managed-store.ts'
import { readHostState } from '../../src/harness/host-state.ts'
import { finalizeManagedCheck, initHostVerifier, inspectHostVerifier, loadAndVerifySubmissionCopy, localSpecDigest,
  prepareManagedCheck, queryHostVerifier, resolveVerifierJournalPath, runHostVerifier, snapshotHash } from '../../src/verifier.ts'
import { engine, until } from './fixture.ts'

const target = { runId: 'run', attemptId: 'attempt' }
const copy = { ...target, resultId: 'done', submissionId: 'submission' }
const text = (path: string, data: string) => ({ path, sha256: sha256(data), size: Buffer.byteLength(data), kind: 'file' as const })
const check = { cwd: '.', program: process.execPath, args: ['-e', 'require("fs").appendFileSync("count","1")'],
  track: ['test.txt'], produces: [], timeoutSeconds: 30 }
const checks = [{ checkId: 'lint', check, build: null }]

test('common v1 raw CRLF, NFC, sorted UTF-8 and public and local specification vectors', () => {
  const files = [text('cafe\u0301.txt','abc'), text('a.txt','A\r\n')]
  assert.equal(snapshotHash(files), 'eb9440d07e026f58eb2e55737d5fdc6e3f3e3150ab3e1c4366ad4ccd50b112eb')
  for (const path of ['café.txt','A.txt','..\\a','a/../b','.','C:\\a','a//b','/abc','a:stream','aux.txt'])
    assert.throws(() => snapshotHash([...files, text(path,'abc')]))
  const local = localSpecDigest([{ checkId: 'lint', check: { ...check, program: 'node', args: ['--check','a.txt'], track: ['a.txt'] } }])
  assert.equal(local,'d5d935e412e742d8a01c119390d09875e2671d5d00ffa1af4dc47c94d35772e6')
  assert.equal(digest({ v: 1, specRef: 's1', localSpecDigest: local, requiredCheckIds: ['lint'], trustedVerifierRefs: ['v1'] }),
    'be3df54dedceab73a34ddeff539fff37411a0dda0a3b17de604f2c236ec13c3e')
})

async function setup(t: TestContext, specs: unknown = checks, cap = 1, data = 'original', rotated = false) {
  let db: ReturnType<typeof openDatabase>
  t.after(() => db?.close())
  const f = await engine(t, {}, {}, false, Date.now)
  const worker = await f.connect()
  await worker.add('worker')
  db = openDatabase()
  const verifier = initHostVerifier(db, { label: 'local', folders: [f.project], commands: 'all', verifierAgent: 'tester' })
  const { verifierConnection, verifierAgent } = verifier
  const verifierGeneration = rotated ? 'legacy:1' : verifier.verifierGeneration
  if (rotated) {
    const dir = join(f.home,'agents',verifierConnection,verifierAgent)
    mkdirSync(join(dir,'scope-1'))
    renameSync(join(dir,'journal.db'),join(dir,'scope-1','journal.db'))
    transaction(db, () => rotateGrant(db,verifierConnection,verifierAgent))
  }
  const ids = { verifierConnection, verifierAgent }
  const spec = { specRef: 's1', localSpecDigest: localSpecDigest(specs), requiredCheckIds: ['lint'], trustedVerifierRefs: ['v1'] }
  const specHash = digest({ v: 1, ...spec })
  const bind = { ...target, ...ids, verifierGeneration, ...spec, specHash, verifierRef: 'v1', requestId: 'bind',
    connection: worker.connection, workerAgent: 'worker', mode: 'mcp', generation: 'legacy:0', grantRef: 'worker',
    verifyMode: 'required', deadline: Date.now() + 120000, initialFollowUps: 1, initialReviewCap: 0, initialCheckCap: cap }
  bindManagedRun(db, bind)
  const folder = join(f.root, 'frozen')
  mkdirSync(folder)
  const bytes = join(folder, 'test.bin')
  writeFileSync(join(f.project,'test.txt'), data)
  writeFileSync(bytes, data)
  chmodSync(bytes, 0o444)
  const files = [{ ...text('test.txt',data), copyRelPath: 'test.bin' }]
  const rootDigest = snapshotHash(files)
  const submissionManifestPath = join(folder, 'manifest.json')
  const manifest = { v: 1, ...copy, createdAt: Date.now(), rootDigest, files }
  writeFileSync(submissionManifestPath,JSON.stringify(manifest))
  const base = { ...copy, submissionManifestPath, specHash, snapshotHash: rootDigest, checkId: 'lint' }
  const prepare = { ...base, requestId: 'prep', checks: specs }
  function reserve(requestId = 'prep') {
    const result = prepareManagedCheck(db, { ...prepare, requestId })
    assert.ok(result.ok)
    const { executionCheckId } = result
    const run = { ...ids, ...target, executionCheckId }
    const finalize = { ...base, executionCheckId, requestId: requestId + '-finish' }
    return { run, finalize, result }
  }
  return { f, db, worker, ids, bind, prepare, reserve, manifest, bytes, verifier }
}

test('lost verifier job consumes one check without declaring the worker lost', async t => {
  const { db,reserve } = await setup(t,checks,2)
  const { finalize } = reserve()
  const receipt = finalizeManagedCheck(db,{ ...finalize, verifierUnavailable:true })
  assert.ok(receipt.ok)
  assert.equal(receipt.verdict,'blocked')
  assert.equal(receipt.verification.verdict,'incomplete')
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets').get()?.uncertain,0)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='execution_interrupted'").get()?.n,0)
  assert.equal(reserve('prep2').result.checkNo,2)
})

test('local activation survives cleanup, ordinary OAuth, inventory and worker identities cannot invoke a verifier', async t => {
  const { db,f,worker,ids,verifier,reserve } = await setup(t)
  transaction(db, () => sweep(db, Date.now()))
  const report = inspectHostVerifier(db, { ...ids, connection: worker.connection, workerAgent: 'worker' })
  assert.equal(report.activated, true)
  const pair = { ...ids, connection: worker.connection, workerAgent: 'worker' }
  assert.throws(() => inspectHostVerifier(db,{ ...pair, copyRoot: f.project }), /submission_copy_corrupted/)
  assert.throws(() => inspectHostVerifier(db,{ ...pair, copyRoot: f.root }), /submission_copy_corrupted/)
  assert.equal(inspectHostVerifier(db,{ ...pair, copyRoot: join(f.root,'frozen') }).activated,true)
  assert.equal(report.generation, 'legacy:0')
  assert.equal(report.verifierGeneration, 'legacy:0')
  assert.ok(!/token|secret|private|dpapi/i.test(JSON.stringify(verifier)))
  assert.equal(inventoryRows(db,Date.now()).length,1)
  const id = ids.verifierConnection
  assert.equal(db.prepare('SELECT count(*) n FROM tokens WHERE connection=?').get(id)?.n,0)
  const client_id = String(db.prepare('SELECT client FROM connections WHERE id=?').get(id)?.client)
  const fake = random()
  db.prepare("INSERT INTO tokens VALUES(?,?,'access',?)").run(hash(fake),id,Date.now()+50000)
  assert.equal((await f.mcp(fake)).status,401)
  assert.equal((await f.form({ client_id, grant_type: 'refresh_token', refresh_token: fake })).status,401)
  assert.equal((await f.register({ client_id })).status,401)
  assert.equal((await f.begin(client_id)).status,401)
  const { run } = reserve()
  await assert.rejects(runHostVerifier({ ...run, verifierConnection: worker.connection }), /credential_unavailable/)
  await assert.rejects(runHostVerifier({ ...run, args: ['forbidden'] }), /invalid_input/)
})

async function execute(input: object) {
  const first = await runHostVerifier(input)
  assert.ok(first.ok, JSON.stringify(first))
  let end = first
  for (let i = 0; i < 25 && end.status === 'running'; ++i) {
    await delay(100)
    const job = await queryHostVerifier(input)
    assert.ok(job.ok, JSON.stringify(job))
    assert.equal(job.job,first.job)
    end = job
  }
  assert.equal(end.status,'exited')
  return end
}

test('prepare and IPC retries recover the same operation, one deduction, one receipt, then acceptance lock and detach', async t => {
  const { f,db,reserve,prepare,ids } = await setup(t)
  const { result,run,finalize } = reserve()
  assert.equal(result.executionAllowed,true)
  assert.equal(result.checkNo,1)
  const replay = reserve().result
  assert.equal(replay.status,'duplicate_receipt')
  assert.equal(replay.executionAllowed,false)
  assert.equal(replay.checkOp,result.checkOp)
  assert.deepEqual(await queryHostVerifier(run),{ ok:false,code:'verifier_journal_op_missing' })
  assert.throws(() => prepareManagedCheck(db, { ...prepare, submissionId: 'different' }), /request_conflict/)
  assert.throws(() => finalizeManagedCheck(db,finalize), /verifier_journal_op_missing/)
  const first = await execute(run)
  assert.equal((await execute(run)).job,first.job)
  assert.equal(readFileSync(join(f.project,'count'),'utf8'),'1')
  assert.equal(db.prepare('SELECT checks_used FROM managed_budgets').get()?.checks_used,1)
  const final = finalizeManagedCheck(db,finalize)
  assert.equal(final.verdict,'passed')
  assert.equal(final.coverage.sameOsUserBoundary,true)
  assert.deepEqual(final.verification.coverage,{ requiredCovered: true, outOfScopeCount: 0 })
  assert.equal(finalizeManagedCheck(db,finalize).receiptId,final.receiptId)
  assert.equal(prepareManagedCheck(db, { ...prepare, requestId: 'new' }).ok,false)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='budget_exhausted'").get()?.n,1)
  db.exec('UPDATE host_events_outbox SET acked_at=1')
  const proof = { resultId: copy.resultId, submissionId: copy.submissionId, snapshotHash: final.snapshotHash,
    specHash: final.specHash, matched: true, checks: [{ checkId:'lint', checkNo:1, receiptId:final.receiptId }] }
  managedWrite(db,Date.now(), () => lockAcceptanceInTx(db,target.runId,target.attemptId,'query',proof,Date.now()))
  assert.throws(() => reserve('locked'), /acceptance_locked/)
  unlinkSync(join(f.home,'agents',ids.verifierConnection,'verifier.dpapi'))
  await until(() => db.prepare('SELECT status FROM managed_acceptance').get()?.status === 'cancel_requested')
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()?.status,'cancel_requested')
  assert.throws(() => reserve('after'), /verifier_detached/)
  db.prepare('UPDATE connections SET revoked=1 WHERE id=?').run(ids.verifierConnection)
  transaction(db, () => reconcileManagedBindings(db,Date.now()))
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()?.status,'cancel_requested')
  const accepted = { ...target, queryId: 'query', acceptanceProof: proof, acceptanceId: 'server',
    requestId: 'accept', status: 'completed' }
  for (const change of [{ receiptId: 'wrong' }, { checkNo: 2 }, { checkId: 'other' }]) {
    const checks = [{ ...proof.checks[0], ...change }]
    assert.throws(() => unbindManagedRun(db,{ ...accepted, acceptanceProof: { ...proof, checks } }), /invalid_decision/)
  }
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()?.status,'cancel_requested')
  assert.throws(() => unbindManagedRun(db,accepted), /verifier_detached/)
  assert.equal(db.prepare('SELECT status FROM managed_acceptance').get()?.status,'accepted_unsettled')
  assert.throws(() => reserve('new-check'), /run_permanently_closed/)
  assert.equal(readFileSync(join(f.project,'count'),'utf8'),'1')
})

test('verifier detachment interrupts a prepared reservation without refunding or starting it', async t => {
  const { db, ids, reserve } = await setup(t)
  const { finalize } = reserve()
  transaction(db, () => rotateGrant(db, ids.verifierConnection, ids.verifierAgent))
  for (let i = 0; i < 2; i++) transaction(db, () => reconcileManagedBindings(db, Date.now()))
  assert.equal(db.prepare('SELECT status FROM managed_checks').get()?.status, 'interrupted')
  assert.equal(db.prepare('SELECT checks_used FROM managed_budgets').get()?.checks_used, 1)
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets').get()?.uncertain, 1)
  assert.equal(db.prepare("SELECT count(*) n FROM host_events_outbox WHERE kind='execution_interrupted'").get()?.n, 1)
  assert.equal(reserve().result.executionAllowed, false)
  assert.throws(() => finalizeManagedCheck(db, finalize), /verifier_detached/)
  assert.equal(db.prepare('SELECT count(*) n FROM verification_receipts').get()?.n, 0)
})

test('revocation closes a running reservation but cannot claim the verifier process has drained', async t => {
  const args = ['-e','setTimeout(()=>{},15000)']
  const { f, db, ids, reserve, worker, bind } = await setup(t, [{ checkId:'lint', check:{ ...check,args } }])
  const { run, finalize } = reserve()
  const started = await runHostVerifier(run)
  assert.ok(started.ok && started.status === 'running')
  assert.equal(db.prepare('SELECT status FROM managed_checks').get()?.status, 'running')
  unbindManagedRun(db, { ...target, requestId:'revoke', status:'revoked' })
  assert.equal(db.prepare('SELECT status FROM managed_checks').get()?.status, 'interrupted')
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets').get()?.uncertain, 1)
  assert.equal(db.prepare('SELECT closed FROM managed_budgets').get()?.closed, 1)
  const state = readHostState(db, target.runId, Date.now())
  assert.ok('holdReasons' in state && state.holdReasons.includes('verifier_not_drained'))
  assert.equal(state.workState.pendingCheckCount, 0)
  assert.throws(() => finalizeManagedCheck(db, finalize), /run_permanently_closed/)
  assert.deepEqual(await runHostVerifier(run), { ok:false, code:'run_permanently_closed' })
  const stop = (connection: string, agent: string) => f.list('grant-stop',connection,agent,'--wait-ms','5000')
  assert.equal((await stop(worker.connection,'worker')).drained, true)
  await worker.add('next')
  const next = { ...bind, requestId:'replace', runId:'child', attemptId:'new', workerAgent:'next',
    parentRelation:'replacement', parentRunId:target.runId, prior:{ attemptId:target.attemptId,
      decisionRef:'replacement', authorityIsolated:true, externalEffectsResolved:true, terminationConfirmed:true } }
  assert.throws(() => bindManagedRun(db,next), /prior_grant_not_drained/)
  assert.equal((await stop(ids.verifierConnection, ids.verifierAgent)).drained, true)
  const drained = readHostState(db, target.runId, Date.now())
  assert.ok('holdReasons' in drained && !drained.holdReasons.includes('verifier_not_drained'))
  assert.equal(db.prepare('SELECT uncertain FROM managed_budgets').get()?.uncertain, 1)
})

test('copy limits, hard links, wrong spec, generation and journal replacement fail closed', async t => {
  const { f,db,prepare,reserve,ids,manifest,bytes } = await setup(t)
  const path = prepare.submissionManifestPath
  const read = () => loadAndVerifySubmissionCopy(path,copy,[f.project],Date.now(),Date.now())
  for (const invalid of [{ ...manifest, files: Array(257).fill(manifest.files[0]) },
    { ...manifest, files: [{ ...manifest.files[0], size: 16 * 1024 * 1024 + 1 }] }, ' '.repeat(524288)]) {
    writeFileSync(path,JSON.stringify(invalid))
    assert.throws(read,/submission_copy_limit_exceeded/)
  }
  writeFileSync(path,JSON.stringify({ ...manifest, createdAt: Date.now() + 120000 }))
  assert.throws(read,/submission_copy_corrupted/)
  writeFileSync(path,JSON.stringify({ ...manifest,resultId:undefined }))
  assert.throws(read,/submission_copy_corrupted/)
  writeFileSync(path,JSON.stringify(manifest))
  const link = join(f.project,'link')
  linkSync(bytes,link)
  assert.throws(read,/submission_copy_corrupted/)
  chmodSync(bytes,0o600)
  unlinkSync(link)
  chmodSync(bytes,0o444)
  assert.throws(() => prepareManagedCheck(db,{ ...prepare, checks: [{ ...checks[0], check: { ...check,args: [] } }] }),/spec_hash_mismatch/)
  const { finalize } = reserve()
  const journal = resolveVerifierJournalPath(f.home,ids.verifierConnection,ids.verifierAgent,'legacy:0')
  assert.equal(resolveVerifierJournalPath(f.home,ids.verifierConnection,ids.verifierAgent,'legacy:1'),
    join(f.home,'agents',ids.verifierConnection,ids.verifierAgent,'scope-1','journal.db'))
  renameSync(journal,journal+'.previous')
  assert.throws(() => finalizeManagedCheck(db,finalize),/verifier_journal_unavailable/)
  copyFileSync(journal+'.previous',journal)
  assert.throws(() => finalizeManagedCheck(db,finalize),/verifier_journal_unavailable/)
  transaction(db, () => rotateGrant(db,ids.verifierConnection,ids.verifierAgent))
  assert.throws(() => finalizeManagedCheck(db,finalize),/verifier_detached/)
})

test('a rotated verifier uses only scope-1 and rechecks both the copy and the living workspace', async t => {
  const { db,reserve,bytes,f,ids } = await setup(t,checks,1,'original',true)
  const { run,result,finalize } = reserve()
  assert.equal(result.verifierGeneration,'legacy:1')
  const job = await execute(run)
  const journal = new DatabaseSync(resolveVerifierJournalPath(f.home,ids.verifierConnection,ids.verifierAgent,'legacy:1'),
    { readOnly:true })
  try { assert.equal(journal.prepare('SELECT job FROM operations WHERE op=?').get(result.checkOp)?.job,job.job) }
  finally { journal.close() }
  chmodSync(bytes,0o600)
  writeFileSync(bytes,'forgery!')
  chmodSync(bytes,0o444)
  assert.throws(() => finalizeManagedCheck(db,finalize),/submission_copy_corrupted/)
  chmodSync(bytes,0o600)
  writeFileSync(bytes,'original')
  chmodSync(bytes,0o444)
  writeFileSync(join(f.project,'test.txt'),'different')
  assert.equal(finalizeManagedCheck(db,finalize).verdict,'missing')
})

test('binary inputs never pass by self-report', async t => {
  const { db,reserve } = await setup(t,checks,1,'\0abc')
  const { run,finalize } = reserve()
  const result = await runHostVerifier(run)
  assert.ok(result.ok)
  assert.equal(result.status,'failed_to_start')
  const receipt = finalizeManagedCheck(db,finalize)
  assert.equal(receipt.verdict,'awaiting_decision')
  assert.equal(receipt.verification.verdict,'incomplete')
  assert.equal(receipt.coverage.requiredCovered,false)
  assert.equal(receipt.coverage.unsupportedBinaryCount,1)
  assert.equal(db.prepare('SELECT kind FROM host_events_outbox').get()?.kind,'decision_needed')
})

test('build and check use the same producer, stale input and wrong fingerprints never pass', async t => {
  const build = { ...check, args: ['-e', 'require("fs").copyFileSync("test.txt","bundle.txt")'],
    produces: ['bundle.txt'], artifacts: ['bundle.txt'] }
  const { db, f, reserve, ids } = await setup(t,[{ checkId:'lint', build, check:{ ...check, track:['bundle.txt'] } }],2)
  const first = reserve()
  assert.deepEqual(await runHostVerifier(first.run), { ok:false,code:'build_missing_or_stale' })
  const producer = await execute({ ...first.run,stage:'build' })
  const consumer = await execute(first.run)
  assert.throws(() => finalizeManagedCheck(db,{ ...first.finalize,checkJob:producer.job }),/verifier_job_mismatch/)
  const journal = new DatabaseSync(resolveVerifierJournalPath(f.home,ids.verifierConnection,ids.verifierAgent,'legacy:0'))
  try {
    const change = journal.prepare('UPDATE operations SET fingerprint=? WHERE op=?')
    change.run('x'.repeat(64),first.result.checkOp)
    assert.throws(() => finalizeManagedCheck(db,first.finalize),/spec_fingerprint_mismatch/)
    change.run(first.result.expectedCheckFingerprint,first.result.checkOp)
  } finally { journal.close() }
  const green = finalizeManagedCheck(db,{ ...first.finalize,buildJob:producer.job,checkJob:consumer.job })
  assert.equal(green.verdict,'passed')
  const next = reserve('second')
  assert.equal(next.result.checkNo,2)
  await execute({ ...next.run,stage:'build' })
  await execute(next.run)
  writeFileSync(join(f.project,'test.txt'),'changed')
  const changed = finalizeManagedCheck(db,next.finalize)
  assert.equal(changed.verdict,'missing')
  assert.equal(changed.coverage.requiredCovered,false)
  db.exec('UPDATE host_events_outbox SET acked_at=1')
  const proof = { resultId:copy.resultId, submissionId:copy.submissionId, snapshotHash:green.snapshotHash,
    specHash:green.specHash,matched:true,checks:[{ checkId:'lint', checkNo:1, receiptId:green.receiptId }] }
  assert.throws(() => managedWrite(db,Date.now(), () =>
    lockAcceptanceInTx(db,target.runId,target.attemptId,'old',proof,Date.now())), /receipt_mismatch/)
})

test('long job is polled outside the CLI timeout, replay joins it and failed rechecks supersede a pass', async t => {
  const args = ['-e', 'const fs=require("fs");if(fs.existsSync("count"))process.exit(3);'+
    'fs.appendFileSync("count","1");setTimeout(()=>{},8300)']
  const { f,db,reserve } = await setup(t,[{ checkId:'lint',check:{ ...check,args } }],2)
  const first = reserve()
  const started = await runHostVerifier(first.run)
  assert.ok(started.ok)
  assert.equal(started.status,'running')
  assert.throws(() => finalizeManagedCheck(db,first.finalize),/check_still_running/)
  const joined = await runHostVerifier(first.run)
  assert.ok(joined.ok)
  assert.equal(joined.job,started.job)
  await delay(8400)
  const polled = await queryHostVerifier(first.run)
  assert.ok(polled.ok)
  assert.equal(polled.job,started.job)
  assert.equal(polled.status,'exited')
  const green = finalizeManagedCheck(db,first.finalize)
  assert.equal(green.verdict,'passed')
  assert.equal(readFileSync(join(f.project,'count'),'utf8'),'1')
  const second = reserve('retry')
  assert.equal((await execute(second.run)).code,3)
  assert.equal(finalizeManagedCheck(db,second.finalize).verdict,'failed')
  assert.equal(finalizeManagedCheck(db,first.finalize).receiptId,green.receiptId)
  assert.equal(db.prepare('SELECT status FROM managed_checks ORDER BY check_no DESC LIMIT 1').get()?.status,'failed')
})

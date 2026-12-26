import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { digest, ManagedError, parse, ref, reject } from './managed-records.ts'
import { compareInputs, type Tracked } from '../worker/inputs.ts'
import { Jobs } from '../worker/jobs.ts'
import type { Row } from '../worker/journal.ts'
import { parts } from '../worker/paths.ts'
import { schemas, type Args, type Config } from '../worker/protocol.ts'
import { logicalPath, type Submission } from './verifier-copy.ts'

const text = z.string().refine(s => s.isWellFormed() && !s.includes('\0'))
const paths = z.array(text).max(16).refine(xs => {
  try { return new Set(xs.map(path => logicalPath(path).toUpperCase())).size === xs.length }
  catch { return false }
})
const common = { cwd: text.default('.'), track: paths, produces: paths.default([]), timeoutSeconds: z.number().positive().default(600) }
const program = { ...common, program: text.min(1), args: z.array(text).default([]) }
const shell = { ...common, shell: z.enum(['powershell','bash']), script: text.min(1) }
const check = z.union([z.strictObject(program), z.strictObject(shell)])
const artifacts = paths.optional()
const build = z.union([z.strictObject({ ...program, artifacts }), z.strictObject({ ...shell, artifacts })])
export const checksSchema = z.array(z.strictObject({ checkId: ref, check, build: build.nullable().default(null) })).min(1)
  .transform(xs => xs.sort((a,b) => a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0))
  .refine(xs => new Set(xs.map(x => x.checkId)).size === xs.length)

export function localSpecDigest(data: unknown) { return digest(parse(checksSchema, data)) }

export function executionArgs(plan: z.infer<typeof check> & { artifacts?: string[] }, op: string) {
  const { artifacts, produces, ...args } = plan
  try { parts(args.cwd) } catch { reject('invalid_check_spec') }
  return parse(schemas.pc_exec, { ...args, ...(produces.length && { produces }), op, waitSeconds: 0 })
}
export function fingerprint(cfg: Config, args: Args<'pc_exec'>) {
  try {
    const plan = Jobs.plan(cfg, args)
    if (!plan.program || plan.seconds !== args.timeoutSeconds) reject('invalid_check_spec')
    return plan.fingerprint
  } catch { reject('invalid_check_spec') }
}

export type Reservation = {
  request_id: string, run_id: string, attempt_id: string, submission_id: string, submission_root_digest: string,
  check_id: string, logical_check_id: string, check_no: number, check_spec_hash: string, status: string,
  verifier_connection_key: string, verifier_agent: string, verifier_generation: string, verifier_ref: string,
  journal_path_sha256: string, journal_identity: string, check_op: string, build_op: string | null,
  check_args_json: string, build_args_json: string | null, check_job: string | null, build_job: string | null,
  expected_check_fingerprint: string, expected_build_fingerprint: string | null,
}

export function operation(cfg: Config, c: Reservation, stage: 'build' | 'check') {
  const json = stage === 'build' ? c.build_args_json : c.check_args_json
  if (!json) reject('invalid_check_spec')
  const args = parse(schemas.pc_exec, JSON.parse(json))
  const expected = stage === 'build' ? c.expected_build_fingerprint : c.expected_check_fingerprint
  if (args.op !== (stage === 'build' ? c.build_op : c.check_op) || args.waitSeconds !== 0 ||
      fingerprint(cfg, args) !== expected) reject('spec_fingerprint_mismatch')
  return { args, expected, job: stage === 'build' ? c.build_job : c.check_job }
}

export function withJournal<T>(cfg: Config, c: Reservation | undefined,
    action: (journal: DatabaseSync, pathHash: string, identity: string) => T) {
  const path = join(cfg.stateDir, 'journal.db')
  let journal
  try {
    if (!cfg.journalExpected || realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase())
      reject('verifier_journal_unavailable')
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n) reject('verifier_journal_unavailable')
    journal = new DatabaseSync(path, { readOnly: true, timeout: 500 })
    journal.exec('BEGIN')
    journal.prepare('SELECT op,job,fingerprint,tracked,produced,outcome FROM operations LIMIT 0').all()
    const nonce = journal.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verifier_identity'").get()
      ? journal.prepare('SELECT id FROM verifier_identity').get()?.id : null
    const identity = digest([String(stat.dev), String(stat.ino), String(stat.birthtimeNs), nonce])
    const pathHash = digest(path)
    if (c && (c.journal_identity !== identity || c.journal_path_sha256 !== pathHash)) reject('verifier_journal_unavailable')
    return action(journal, pathHash, identity)
  } catch (e) {
    if (e instanceof ManagedError) throw e
    reject('verifier_journal_unavailable')
  } finally { journal?.close() }
}

export function readOperation(db: DatabaseSync, op: ReturnType<typeof operation>) {
  const row = db.prepare('SELECT * FROM operations WHERE op=?').get(op.args.op) as Row | undefined
  if (!row) {
    if (op.job) reject('verifier_journal_op_missing')
    return
  }
  if (row.fingerprint !== op.expected || !row.job || (op.job && row.job !== op.job)) reject('spec_fingerprint_mismatch')
  const outcome = row.outcome ? JSON.parse(row.outcome) : null
  if (outcome && outcome.job !== row.job) reject('verifier_job_mismatch')
  return { row, outcome, args: op.args }
}

type Entry = NonNullable<ReturnType<typeof readOperation>>
function evidence(cfg: Config, entry: Entry, outputs = false) {
  const recorded = (outputs ? entry.row.produced : entry.row.tracked) ?? '[]'
  const expected = (outputs ? entry.args.produces : entry.args.track) ?? []
  const items = JSON.parse(recorded) as Tracked[]
  if (!expected.length || items.length !== expected.length || items.some((f,i) => f.path !== expected[i]))
    reject('verifier_evidence_missing')
  // Re-sample now using the worker's exact byte, identity and timestamp
  // checks. A client-supplied pc_job result cannot upgrade an observation.
  return compareInputs(cfg, items)
}

type Verdict = 'passed' | 'failed' | 'missing' | 'interrupted' | 'awaiting_decision' | 'blocked'
export function evaluate(cfg: Config, copy: Submission, c: Reservation, journal: DatabaseSync,
    input: { checkJob?: string, buildJob?: string, verifierUnavailable?: boolean }) {
  const checkPlan = operation(cfg,c,'check')
  const buildPlan = c.build_op ? operation(cfg,c,'build') : null
  const check = readOperation(journal, checkPlan)
  const build = buildPlan && readOperation(journal, buildPlan)
  if ((input.checkJob && input.checkJob !== check?.row.job) || (input.buildJob && input.buildJob !== build?.row.job))
    reject('verifier_job_mismatch')
  const all = new Set([...(checkPlan.args.track ?? []), ...(buildPlan?.args.track ?? []),
    ...(buildPlan?.args.produces ?? []), ...(checkPlan.args.produces ?? [])].map(logicalPath))
  const binary = [...copy.files].filter(([,file]) => file.binary)
  const coverage = { requiredCovered: false, outOfScopeCount: [...copy.files.keys()].filter(p => !all.has(p)).length,
    trackedFiles: all.size, buildTracked: !!buildPlan, unsupportedBinaryCount: binary.length,
    untrackedChangesPossible: true, sameOsUserBoundary: true }
  const finish = (verdict: Verdict, revision: string | null = null) =>
    ({ verdict, revision, coverage, checkJob: check?.row.job ?? null, buildJob: build?.row.job ?? null })
  if (input.verifierUnavailable) return finish('blocked')
  if (binary.some(([p]) => all.has(p))) return finish('awaiting_decision')
  const inputs: Record<string,string> = Object.create(null)
  const produced = new Map<string, Tracked>()
  for (const stage of buildPlan ? [build, check] : [check]) {
    if (!stage) reject('verifier_journal_op_missing')
    const { row, outcome } = stage
    if (!outcome) reject('check_still_running')
    if (outcome.status === 'failed_to_start' && ['not_text','too_large'].includes(outcome.unsupportedInput)) {
      if (outcome.unsupportedInput === 'not_text') coverage.unsupportedBinaryCount++
      return finish('awaiting_decision')
    }
    if (outcome.status !== 'exited' || !Number.isSafeInteger(outcome.code)) return finish('interrupted')
    if (outcome.code !== 0) return finish('failed')
    for (const f of evidence(cfg,stage)) {
      if (f.state === 'unknown' || !f.version) return finish('awaiting_decision')
      if (f.state !== 'match' || f.warning) return finish('missing')
      const path = logicalPath(f.path)
      const artifact = produced.get(path)
      if (artifact && (f.producer !== build?.row.job || f.version !== artifact.version || f.stamp !== artifact.stamp))
        reject('build_missing_or_stale')
      if (!artifact && f.producer) reject('build_missing_or_stale')
      if (!artifact || copy.files.has(path)) {
        if (copy.files.get(path)?.version !== f.version) return finish('missing')
      }
      inputs[path] = f.version
    }
    if (stage.args.produces) for (const out of evidence(cfg, stage, true)) {
      if (out.state === 'unknown' || !out.version) return finish('awaiting_decision')
      if (out.state !== 'match') return finish('missing')
      const path = logicalPath(out.path)
      if (copy.files.has(path) && copy.files.get(path)?.version !== out.version) return finish('missing')
      if (row === build?.row) produced.set(path, out)
      inputs[path] = out.version
    }
  }
  coverage.requiredCovered = true
  return finish('passed', digest(inputs))
}

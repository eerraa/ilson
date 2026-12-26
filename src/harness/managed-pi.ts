import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { z } from 'zod'
import { checkManagement, openManagement } from '../management-state.ts'
import { homePath, snapshotAt, stopCount } from '../state.ts'
import { hasTable } from './managed-schema.ts'
import { agentPattern, checkPermission, connectionPattern } from '../grants.ts'
import { readGrantStopStatus } from '../core/grant-stop.ts'
import { acquireManagedLock } from './session-lock.ts'
import { acceptanceLocked, activeBinding, epoch, hostVerifier, managedWrite, recordExecutionUncertain,
  requireLive, transitionManagedBinding } from './managed-store.ts'
import { appendHostEvent, digest, parse, ref, reject, requireBinding } from './managed-records.ts'
import { exhausted, readBudget, reconcileLegacyReview, remaining, reserveDeduction, tightenDeadline } from './budget-ledger.ts'

const fileTask = z.strictObject({
  runId: ref, attemptId: ref, connection: z.string().regex(connectionPattern),
  exchangeConnection: z.string().regex(connectionPattern), exchangeAgent: z.string().regex(agentPattern),
  exchangeGeneration: z.string().optional(), externalRemaining: z.int().nonnegative().optional(),
})
// The automatic dot transport has no exchange grant or folder. The policy is the
// registration reference and the digest of the published file list.
const dotTask = z.strictObject({
  runId: ref, attemptId: ref, connection: z.string().regex(connectionPattern),
  dot: z.strictObject({ conn: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    peerRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/), filesDigest: z.string().regex(/^[0-9a-f]{64}$/) }),
  externalRemaining: z.int().nonnegative().optional(),
})
const managedTask = z.union([fileTask, dotTask])
export type ManagedTask = z.infer<typeof managedTask>
type Session = {
  managed: ManagedTask, task: string, agent: string, generation: string, scope: string, followUps: number,
  cwd: string, privateDir: string, filename: string, exchangeDir?: string, resume?: string, deadline: number
}
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const ilsonVersion = String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version)

// Only after this process holds the run lock: no other holder of an open dot record can be alive.
function abortStaleDot(db: Parameters<typeof recordExecutionUncertain>[0], runId: string, now: number) {
  if (!hasTable(db, 'managed_dot_sessions')) return 0
  // Its read registration ends with it. The caller records the uncertainty in the same transaction.
  if (hasTable(db, 'managed_dot_reads')) db.prepare('UPDATE managed_dot_reads SET closed=1 WHERE run_id=? AND closed=0').run(runId)
  return Number(db.prepare(`UPDATE managed_dot_sessions SET state='aborted',closed_at=?
    WHERE run_id=? AND state='open'`).run(now, runId).changes)
}

export async function openManagedPi(s: Session) {
  const managed = parse(managedTask, s.managed)
  const { runId, attemptId, connection, externalRemaining } = managed
  const dot = 'dot' in managed ? managed.dot : undefined
  const file = 'dot' in managed ? undefined : managed
  if (runId !== s.task || file && connection === file.exchangeConnection && file.exchangeAgent === s.agent ||
      !dot === !s.exchangeDir) reject('session_binding_mismatch')
  const db = openManagement(true, 'unavailable')
  let release: (() => void) | undefined
  let closed = false
  let opened = false
  let externalLeft = externalRemaining ?? Infinity
  // The time is read under the write lock (see transactionAt).
  const write = <T>(action: (now: number) => T) => {
    if (closed) reject('session_closed')
    return managedWrite(db, Date.now, action)
  }
  function current(now: number) {
    const b = requireLive(db, runId, attemptId, now)
    if (b.connection !== connection || b.worker_agent !== s.agent || b.generation !== s.generation || b.mode !== 'pi_bridge')
      reject('session_binding_mismatch')
    if (!['bound','running'].includes(b.status) || acceptanceLocked(db, runId)) reject('invalid_transition')
    const worker = checkPermission(db, connection, s.agent, now, stopCount(db), true)
    if (dot) {
      if (worker?.root !== s.cwd || worker.write || worker.commands !== 'none' || worker.policyEpoch) reject('grant_not_live')
      if (opened && (b.session_attempt !== attemptId || b.exchange_connection ||
          !db.prepare("SELECT 1 FROM managed_dot_sessions WHERE attempt_id=? AND run_id=? AND state='open'").get(attemptId, runId)))
        reject('session_binding_mismatch')
      return b
    }
    const { exchangeConnection, exchangeAgent } = file!
    const exchange = checkPermission(db, exchangeConnection, exchangeAgent, now, stopCount(db), true)
    const dir = statSync(s.exchangeDir!, { bigint: true })
    if (file!.exchangeGeneration && file!.exchangeGeneration !== 'legacy:' + exchange?.edition)
      reject('generation_mismatch')
    if (b.session_attempt === attemptId && (b.exchange_generation !== 'legacy:' + exchange?.edition ||
        b.exchange_epoch !== epoch(db, exchangeConnection))) reject('generation_mismatch')
    if (worker?.root !== s.cwd || !exchange || exchange.policyEpoch || exchange.root !== s.exchangeDir ||
        exchange.rootId.dev !== String(dir.dev) || exchange.rootId.ino !== String(dir.ino) ||
        hostVerifier(db, exchangeConnection) || activeBinding(db, exchangeConnection, exchangeAgent) ||
        readGrantStopStatus(db, exchangeConnection, exchangeAgent, now)) reject('grant_not_live')
    return b
  }
  try {
    checkManagement(db, 'unavailable')
    const home = realpathSync.native(homePath())
    release = await acquireManagedLock(home, runId, attemptId, s.privateDir, s.filename,
      () => write(now => {
        recordExecutionUncertain(db, runId, attemptId, 'crash_recovered', now)
        abortStaleDot(db, runId, now)
      }))
    // An open dot record without its lock file: the previous holder ended before it
    // could close the record. Recover like a stale lock and start nothing.
    if (dot && write(now => {
      if (!hasTable(db, 'managed_dot_sessions') || !abortStaleDot(db, runId, now)) return false
      recordExecutionUncertain(db, runId, attemptId, 'crash_recovered', now)
      return true
    })) reject('crash_recovered_uncertain')
    const deadline = write(now => {
      const b = current(now)
      const budget = readBudget(db, b)
      if (s.followUps !== budget.initial_follow_ups) reject('scope_mismatch')
      // A dot attempt never continues an earlier SDK session. A confirmed new attempt
      // starts a fresh session in its own new folder; the scope pin still holds the policy.
      if (dot ? b.session_dir_real === s.privateDir : b.session_dir_real && b.session_dir_real !== s.privateDir)
        reject('private_dir_mismatch')
      const scope = createHash('sha256').update(s.scope).digest('hex')
      if ((dot ? s.resume !== undefined : b.session_file !== (s.resume ?? null)) ||
          budget.scope_hash && budget.scope_hash !== scope ||
          b.session_attempt === attemptId) reject('session_binding_mismatch')
      if (b.exchange_connection && b.exchange_agent) {
        const old = readGrantStopStatus(db, b.exchange_connection, b.exchange_agent, now)
        if (!old?.ended || !old.drained || b.exchange_dir === s.exchangeDir) reject('exchange_not_drained')
      }
      if (db.prepare("SELECT 1 FROM managed_dot_sessions WHERE run_id=? AND state='open'").get(runId))
        reject('exchange_not_drained')
      const scopeHash = scope
      if (dot) {
        const connKey = sha256(dot.conn)
        if (db.prepare('SELECT 1 FROM managed_dot_sessions WHERE conn_key=? OR attempt_id=?').get(connKey, attemptId))
          reject('session_binding_mismatch')
        const boot = db.prepare('SELECT boot FROM router WHERE id=1').get()?.boot
        const pin = digest({ protocol: 'ilson-dot/1', ilson: ilsonVersion, scope: scopeHash, peerRef: dot.peerRef,
          files: dot.filesDigest })
        db.prepare(`INSERT INTO managed_dot_sessions(attempt_id,run_id,conn_key,peer_ref,files_digest,pin,boot,state,opened_at)
          VALUES (?,?,?,?,?,?,?,'open',?)`).run(attemptId, runId, connKey, dot.peerRef, dot.filesDigest, pin,
          typeof boot === 'string' ? boot : null, now)
        db.prepare(`UPDATE managed_bindings SET session_dir_real=?,session_file=?,session_attempt=?,
          exchange_connection=NULL,exchange_agent=NULL,exchange_dir=NULL,exchange_generation=NULL,exchange_epoch=NULL,
          updated_at=? WHERE run_id=? AND attempt_id=?`).run(s.privateDir, s.filename, attemptId, now, runId, attemptId)
        db.prepare('UPDATE managed_budgets SET scope_hash=? WHERE run_id=?').run(scope, runId)
        return tightenDeadline(db, b, s.deadline, now)
      }
      const { exchangeConnection, exchangeAgent } = file!
      const pathKey = digest(s.exchangeDir!.toLowerCase())
      const grantKey = digest([exchangeConnection, exchangeAgent])
      if (db.prepare('SELECT 1 FROM managed_attempts WHERE exchange_path_key=? OR exchange_grant_key=?').get(pathKey, grantKey))
        reject('exchange_not_drained')
      db.prepare('UPDATE managed_attempts SET exchange_path_key=?,exchange_grant_key=? WHERE run_id=? AND attempt_id=?')
        .run(pathKey, grantKey, runId, attemptId)
      const exchange = checkPermission(db, exchangeConnection, exchangeAgent, now, stopCount(db), true)!
      db.prepare(`UPDATE managed_bindings SET session_dir_real=?,session_file=?,session_attempt=?,
        exchange_connection=?,exchange_agent=?,exchange_dir=?,exchange_generation=?,exchange_epoch=?,updated_at=? WHERE run_id=? AND attempt_id=?`)
        .run(s.privateDir, s.filename, attemptId, exchangeConnection, exchangeAgent, s.exchangeDir!,
          'legacy:' + exchange.edition, epoch(db, exchangeConnection), now, runId, attemptId)
      db.prepare('UPDATE managed_budgets SET scope_hash=? WHERE run_id=?').run(scope, runId)
      return tightenDeadline(db, b, s.deadline, now)
    })
    opened = true
    function guard() {
      if (closed) reject('session_closed')
      const b = snapshotAt(db, Date.now, current)
      if (b.session_attempt !== attemptId || b.session_file !== s.filename) reject('session_binding_mismatch')
    }
    return {
      deadline, guard,
      reviewUsed(hasReview: boolean) {
        return write(now => {
          const b = current(now)
          reconcileLegacyReview(db, b, hasReview, now)
          return remaining(readBudget(db, b)).reviews === 0
        })
      },
      allowance() {
        return write(now => {
          const b = current(now)
          transitionManagedBinding(db, runId, 'running', { attemptId, now })
          return Math.min(remaining(readBudget(db, b)).followUps, externalLeft)
        })
      },
      reserve(kind: 'review' | 'follow_up', baseRevision: string) {
        if (kind === 'follow_up' && externalLeft <= 0) return false
        const deducted = write(now => {
          current(now)
          const id = attemptId + ':' + kind + ':' + randomUUID()
          const result = reserveDeduction(db, { runId, attemptId, requestId: id.length <= 160 ? id : randomUUID(),
            kind, delta: 1, now, baseRevision })
          return result === 'deducted'
        })
        if (deducted && kind === 'follow_up') externalLeft--
        return deducted
      },
      noAllowance() {
        write(now => {
          const b = current(now)
          const row = readBudget(db, b)
          if (!remaining(row).followUps) exhausted(db, b, 'follow_ups', row.effective_deadline, now)
        })
      },
      // Ilson ended a dot session itself with no effect left unknown. Interrupted, not uncertain.
      stopClean() {
        write(now => {
          const b = requireBinding(db, runId, attemptId)
          if (!['bound', 'running'].includes(b.status) || readBudget(db, b).uncertain) throw Error('Stop state unknown')
          transitionManagedBinding(db, runId, 'interrupted', { now, attemptId, internal: true })
          appendHostEvent(db, runId, attemptId, 'execution_interrupted', { reasonCode: 'aborted', uncertain: false }, now)
        })
      },
      interrupt(aborted: boolean) {
        write(now => {
          requireBinding(db, runId, attemptId)
          recordExecutionUncertain(db, runId, attemptId, now >= deadline ? 'deadline_reached' :
            aborted ? 'aborted' : 'transport_error', now)
        })
      },
      // A dot record closes only with a confirmed local cleanup. Without one it stays open.
      dispose(outcome?: 'closed' | 'aborted') {
        if (closed) return
        let recorded: 'closed' | 'aborted' | undefined
        try {
          if (dot && outcome && write(now => db.prepare(`UPDATE managed_dot_sessions SET state=?,closed_at=?
            WHERE attempt_id=? AND run_id=? AND state='open'`).run(outcome, now, attemptId, runId).changes)) recorded = outcome
        } catch { /* left open: pending until recovered under the run lock */ }
        closed = true
        try { release?.() } finally { db.close() }
        return recorded
      },
    }
  } catch (error) {
    try { release?.() } finally { db.close() }
    throw error
  }
}
export type ManagedPi = Awaited<ReturnType<typeof openManagedPi>>

// A relaunch of an attempt whose dot session already opened never starts a model
// call. Holding the run lock proves the earlier holder is gone: an open record or a
// stale lock file is then recovered as uncertain, and nothing else is cleaned.
export async function recoverDotSession(runId: string, attemptId: string) {
  const db = openManagement(true, 'unavailable')
  try {
    checkManagement(db, 'unavailable')
    const b = requireBinding(db, runId, attemptId)
    if (b.session_attempt !== attemptId || !b.session_dir_real || !b.session_file || !hasTable(db, 'managed_dot_sessions') ||
        !db.prepare('SELECT 1 FROM managed_dot_sessions WHERE attempt_id=? AND run_id=?').get(attemptId, runId)) return false
    const write = <T>(action: (now: number) => T) => managedWrite(db, Date.now, action)
    const recover = (now: number) => {
      abortStaleDot(db, runId, now)
      recordExecutionUncertain(db, runId, attemptId, 'crash_recovered', now)
    }
    let release: (() => void) | undefined
    try {
      release = await acquireManagedLock(realpathSync.native(homePath()), runId, attemptId, b.session_dir_real,
        b.session_file, () => write(recover))
    } catch (error) {
      if ((error as Error).message === 'crash_recovered_uncertain') return true
      throw error
    }
    try {
      return write(now => {
        if (!db.prepare("SELECT 1 FROM managed_dot_sessions WHERE run_id=? AND state='open'").get(runId)) return false
        recover(now)
        return true
      })
    } finally { release() }
  } finally { db.close() }
}

import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { z } from 'zod'
import { checkManagement, openManagement } from '../management-state.ts'
import { homePath, snapshotAt, stopCount } from '../state.ts'
import { agentPattern, checkPermission, connectionPattern } from '../grants.ts'
import { readGrantStopStatus } from '../core/grant-stop.ts'
import { acquireManagedLock } from './session-lock.ts'
import { acceptanceLocked, activeBinding, epoch, hostVerifier, managedWrite, recordExecutionUncertain,
  requireLive, transitionManagedBinding } from './managed-store.ts'
import { digest, parse, ref, reject, requireBinding } from './managed-records.ts'
import { exhausted, readBudget, remaining, reserveDeduction, tightenDeadline } from './budget-ledger.ts'

const managedTask = z.strictObject({
  runId: ref, attemptId: ref, connection: z.string().regex(connectionPattern),
  exchangeConnection: z.string().regex(connectionPattern), exchangeAgent: z.string().regex(agentPattern),
  exchangeGeneration: z.string().optional(), externalRemaining: z.int().nonnegative().optional(),
})
export type ManagedTask = z.infer<typeof managedTask>
type Session = {
  managed: ManagedTask, task: string, agent: string, generation: string, scope: string, followUps: number,
  cwd: string, privateDir: string, filename: string, exchangeDir: string, resume?: string, deadline: number
}

export async function openManagedPi(s: Session) {
  const { runId, attemptId, connection, exchangeConnection, exchangeAgent, exchangeGeneration, externalRemaining } =
    parse(managedTask, s.managed)
  if (runId !== s.task || connection === exchangeConnection && exchangeAgent === s.agent) reject('session_binding_mismatch')
  const db = openManagement(true, 'unavailable')
  let release: (() => void) | undefined
  let closed = false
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
    const exchange = checkPermission(db, exchangeConnection, exchangeAgent, now, stopCount(db), true)
    const dir = statSync(s.exchangeDir, { bigint: true })
    if (exchangeGeneration && exchangeGeneration !== 'grant:' + exchange?.edition)
      reject('generation_mismatch')
    if (b.session_attempt === attemptId && (b.exchange_generation !== 'grant:' + exchange?.edition ||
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
      () => write(now => recordExecutionUncertain(db, runId, attemptId, 'crash_recovered', now)))
    const deadline = write(now => {
      const b = current(now)
      const budget = readBudget(db, b)
      if (s.followUps !== budget.initial_follow_ups) reject('scope_mismatch')
      if (b.session_dir_real && b.session_dir_real !== s.privateDir) reject('private_dir_mismatch')
      const scope = createHash('sha256').update(s.scope).digest('hex')
      if (b.session_file !== (s.resume ?? null) || budget.scope_hash && budget.scope_hash !== scope ||
          b.session_attempt === attemptId) reject('session_binding_mismatch')
      if (b.exchange_connection && b.exchange_agent) {
        const old = readGrantStopStatus(db, b.exchange_connection, b.exchange_agent, now)
        if (!old?.ended || !old.drained || b.exchange_dir === s.exchangeDir) reject('exchange_not_drained')
      }
      const pathKey = digest(s.exchangeDir.toLowerCase())
      const grantKey = digest([exchangeConnection, exchangeAgent])
      if (db.prepare('SELECT 1 FROM managed_attempts WHERE exchange_path_key=? OR exchange_grant_key=?').get(pathKey, grantKey))
        reject('exchange_not_drained')
      db.prepare('UPDATE managed_attempts SET exchange_path_key=?,exchange_grant_key=? WHERE run_id=? AND attempt_id=?')
        .run(pathKey, grantKey, runId, attemptId)
      const exchange = checkPermission(db, exchangeConnection, exchangeAgent, now, stopCount(db), true)!
      db.prepare(`UPDATE managed_bindings SET session_dir_real=?,session_file=?,session_attempt=?,
        exchange_connection=?,exchange_agent=?,exchange_dir=?,exchange_generation=?,exchange_epoch=?,updated_at=? WHERE run_id=? AND attempt_id=?`)
        .run(s.privateDir, s.filename, attemptId, exchangeConnection, exchangeAgent, s.exchangeDir,
          'grant:' + exchange.edition, epoch(db, exchangeConnection), now, runId, attemptId)
      db.prepare('UPDATE managed_budgets SET scope_hash=? WHERE run_id=?').run(scope, runId)
      return tightenDeadline(db, b, s.deadline, now)
    })
    function guard() {
      if (closed) reject('session_closed')
      const b = snapshotAt(db, Date.now, current)
      if (b.session_attempt !== attemptId || b.session_file !== s.filename) reject('session_binding_mismatch')
    }
    return {
      deadline, guard,
      reviewUsed: () => write(now => remaining(readBudget(db, current(now))).reviews === 0),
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
      interrupt(aborted: boolean) {
        write(now => {
          requireBinding(db, runId, attemptId)
          recordExecutionUncertain(db, runId, attemptId, now >= deadline ? 'deadline_reached' :
            aborted ? 'aborted' : 'transport_error', now)
        })
      },
      dispose() {
        if (closed) return
        closed = true
        try { release?.() } finally { db.close() }
      },
    }
  } catch (error) {
    try { release?.() } finally { db.close() }
    throw error
  }
}
export type ManagedPi = Awaited<ReturnType<typeof openManagedPi>>

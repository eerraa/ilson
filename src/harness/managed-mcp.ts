import type { DatabaseSync } from 'node:sqlite'
import type { Grant } from '../grants.ts'
import { acceptanceLocked, activeBinding, hasTable, inspectBinding, recordExecutionUncertain,
  reconcileManagedBindings, transitionManagedBinding } from './managed-store.ts'
import { bindingFor, terminal } from './managed-records.ts'
import { snapshotAt, transactionAt, type Clock } from '../state.ts'
import type { Ticket } from '../core/work.ts'

export type Admission = Ticket | undefined

// Read-only. The time is read once the read snapshot is held (see snapshotAt).
export function managedWorkerCurrent(db: DatabaseSync, grant: Grant, clock: Clock, ticket?: Ticket) {
  return snapshotAt(db, clock, now => workerCurrent(db, grant, now, ticket))
}

function workerCurrent(db: DatabaseSync, grant: Grant, now: number, ticket?: Ticket) {
  if (!hasTable(db, 'managed_bindings')) return !ticket
  const b = activeBinding(db, grant.connection, grant.agent)
  if (!b) {
    // A terminal binding must not silently revert the same authority to standalone access.
    return !ticket && !db.prepare(`SELECT 1 FROM managed_bindings
      WHERE connection=? AND worker_agent=? AND generation=?`)
      .get(grant.connection, grant.agent, 'grant:' + grant.edition)
  }
  if (ticket && (b.run_id !== ticket.runId || b.attempt_id !== ticket.attemptId)) return false
  const state = inspectBinding(db, b, now)
  return !grant.policyEpoch && b.generation === 'grant:' + grant.edition &&
    state.workerGrantLive && state.verifierLive && now < state.budget.effective_deadline &&
    !state.budget.uncertain && !acceptanceLocked(db, b.run_id) &&
    (b.status === 'bound' || b.status === 'running') && (b.mode === 'mcp' || b.session_attempt === b.attempt_id)
}

export function managedCurrent(db: DatabaseSync, grant: Grant, clock: Clock, ticket?: Ticket) {
  return snapshotAt(db, clock, now => {
    if (!hasTable(db, 'managed_bindings')) return !ticket
    if (!ticket && activeBinding(db, grant.connection, grant.agent)) return false
    return workerCurrent(db, grant, now, ticket)
  })
}

export function onManagedCallAdmitted(db: DatabaseSync, grant: Grant, id: string, boot: string, clock: Clock) {
  if (!hasTable(db, 'managed_bindings')) return
  return transactionAt(db, clock, now => {
    const b = activeBinding(db, grant.connection, grant.agent)
    if (!workerCurrent(db, grant, now)) return false as const
    if (!b) return
    const { run_id: runId, attempt_id: attemptId } = b
    // A failed boot reconciliation must fence this attempt, not an unrelated grant.
    if (db.prepare('SELECT 1 FROM managed_activity WHERE run_id=? AND attempt_id=? AND boot<>? LIMIT 1')
      .get(runId, attemptId, boot)) return false as const
    if (b.status === 'bound') transitionManagedBinding(db, runId, 'running', { attemptId, now })
    db.prepare('INSERT INTO managed_activity(id,run_id,attempt_id,boot) VALUES (?,?,?,?)').run(id, runId, attemptId, boot)
    return { runId, attemptId, id, boot }
  })
}

// Track jobs beyond the request that started them. manager_tasks is published only on heartbeat.
export function managedJob(db: DatabaseSync, grant: Grant, id: string, boot: string, starting: boolean) {
  if (!hasTable(db, 'managed_bindings')) return
  if (!starting) {
    db.prepare('DELETE FROM managed_activity WHERE id=? AND boot=?').run(id, boot)
    return
  }
  const b = activeBinding(db, grant.connection, grant.agent)
  if (b) db.prepare('INSERT INTO managed_activity(id,run_id,attempt_id,boot) VALUES (?,?,?,?)').run(id, b.run_id, b.attempt_id, boot)
}

export function finishManagedCall(db: DatabaseSync, ticket: Admission, uncertain: boolean, clock: Clock) {
  if (!ticket) return
  transactionAt(db, clock, now => {
    const { runId, attemptId, id } = ticket
    const b = bindingFor(db, runId)
    if (uncertain && b?.attempt_id === attemptId) recordExecutionUncertain(db, runId, attemptId, 'worker_lost', now)
    db.prepare('DELETE FROM managed_activity WHERE id=?').run(id)
  })
}

export function onWorkerInterrupted(db: DatabaseSync, grant: Grant, boot: string, clock: Clock) {
  if (!hasTable(db, 'managed_bindings')) return
  transactionAt(db, clock, now => {
    const rows = db.prepare(`SELECT DISTINCT a.run_id,a.attempt_id FROM managed_activity a
      JOIN managed_bindings b ON b.run_id=a.run_id WHERE a.boot=? AND b.connection=? AND b.worker_agent=?`)
      .all(boot, grant.connection, grant.agent)
    for (const row of rows) {
      recordExecutionUncertain(db, String(row.run_id), String(row.attempt_id), 'worker_lost', now)
      db.prepare('DELETE FROM managed_activity WHERE run_id=? AND boot=?').run(row.run_id!, boot)
    }
  })
}

// Reconciles under the write lock with the time read there.
export function managedTick(db: DatabaseSync, boot: string, clock: Clock) {
  if (!hasTable(db, 'managed_bindings')) return
  transactionAt(db, clock, now => {
    const stale = db.prepare('SELECT DISTINCT run_id,attempt_id FROM managed_activity WHERE boot<>?').all(boot)
    for (const row of stale) {
      const b = bindingFor(db, String(row.run_id))
      if (b && b.attempt_id === row.attempt_id && (!terminal(b) || b.status === 'revoked'))
        recordExecutionUncertain(db, b.run_id, b.attempt_id, 'worker_lost', now)
    }
    if (stale.length) db.prepare('DELETE FROM managed_activity WHERE boot<>?').run(boot)
    reconcileManagedBindings(db, now)
  })
}

import type { DatabaseSync } from 'node:sqlite'
import { refuse } from '../management-state.ts'
import { hasColumn, hasTable } from '../core/schema.ts'
import { hash } from '../state.ts'
import { detachVerifierInTx, digest, pendingWork } from './managed-store.ts'
import { pruneDotReads, terminal, type Binding } from './managed-records.ts'
import { streamsOf } from './host-events.ts'

const managedChildren = ['verification_receipts','managed_checks','host_events_outbox','managed_resume_requests',
  'managed_command_receipts','managed_approval_refs','managed_acceptance','managed_activity','managed_attempts',
  'managed_budget_deductions','managed_budgets']
// Installed only once a Pi session or a model peer first uses them.
const optionalChildren = ['managed_dot_sessions','managed_dot_reads','managed_dot_rpc','managed_pi_rpc']

export function checkDeletionSchema(db: DatabaseSync) {
  for (const column of ['connection','verifier_connection','exchange_connection','run_id'])
    if (!hasColumn(db, 'managed_bindings', column)) refuse('unavailable')
  for (const table of managedChildren) if (!hasColumn(db, table, 'run_id')) refuse('unavailable')
}

export function deletionState(db: DatabaseSync, id: string) {
  return db.prepare(`SELECT run_id,attempt_id,status,mode,verify_mode,verifier_detached,
      connection=? AS is_worker, verifier_connection=? AS is_verifier, updated_at,
      (SELECT count(*) FROM host_events_outbox o WHERE o.run_id=b.run_id AND acked_at IS NULL) AS unacked
      FROM managed_bindings b WHERE connection=? OR verifier_connection=? OR exchange_connection=? ORDER BY rowid`)
      .all(id, id, id, id, id)
}

// Never erase the only record of an outstanding delivery, acceptance or live exchange.
// Non-reversible IDs survive removal so deleting a replacement cannot reopen its parent.
export function removeManaged(db: DatabaseSync, id: string) {
  const now = Date.now()
  const retired = db.prepare('INSERT OR IGNORE INTO managed_retired_ids VALUES (?)')
  const workers = db.prepare('SELECT * FROM managed_bindings WHERE connection=?').all(id) as Binding[]
  for (const b of workers) {
    const run = b.run_id
    const work = pendingWork(db, b, now)
    if (!terminal(b) || work.exchangePending || work.verifierDrainPending || work.activeTaskCount ||
        db.prepare('SELECT 1 FROM managed_activity WHERE run_id=?').get(run) ||
        db.prepare("SELECT 1 FROM managed_checks WHERE run_id=? AND status IN ('prepared','running')").get(run) ||
        db.prepare("SELECT 1 FROM managed_acceptance WHERE run_id=? AND status IN ('pending','cancel_requested')").get(run) ||
        db.prepare('SELECT 1 FROM host_events_outbox WHERE run_id=? AND (acked_at IS NULL OR gap OR conflict)').get(run))
      refuse('unavailable')
    // Every issued sequence must be covered by an actual ACK or an explicit
    // owner loss record. Never let a missing outbox row authorize deletion.
    for (const stream of streamsOf(db, run)) {
      let through = stream.ackedThrough
      for (const loss of stream.losses ?? []) {
        if (loss.firstSeq !== through + 1) refuse('unavailable')
        through = loss.lastSeq
      }
      if (through !== stream.lastSeq) refuse('unavailable')
    }
    retired.run(digest(['run', run]))
    if (b.parent_run_id) retired.run(digest(['replaced', b.parent_run_id]))
    for (const row of db.prepare('SELECT attempt_id FROM managed_attempts WHERE run_id=?').all(run))
      retired.run(digest(['attempt', row.attempt_id]))
    for (const row of db.prepare('SELECT request_id FROM managed_command_receipts WHERE run_id=?').all(run))
      retired.run(digest(['request', row.request_id]))
    if (b.session_file) {
      db.exec('CREATE TABLE IF NOT EXISTS managed_lock_cleanup (owner TEXT, file_key TEXT PRIMARY KEY) STRICT')
      db.prepare('INSERT OR IGNORE INTO managed_lock_cleanup VALUES (?,?)').run(hash(id), digest(run).slice(0, 24))
    }
    // The calls carry only the attempt, so they go while the attempts still name the run.
    if (hasTable(db, 'managed_dot_calls')) db.prepare(`DELETE FROM managed_dot_calls
      WHERE attempt_id IN (SELECT attempt_id FROM managed_attempts WHERE run_id=?)`).run(run)
    for (const table of optionalChildren) if (hasTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE run_id=?`).run(run)
    for (const table of managedChildren) db.prepare(`DELETE FROM ${table} WHERE run_id=?`).run(run)
    db.prepare('DELETE FROM managed_bindings WHERE run_id=?').run(run)
  }
  for (const b of db.prepare('SELECT * FROM managed_bindings WHERE exchange_connection=?').all(id) as Binding[]) {
    if (!terminal(b) || pendingWork(db, b, now).exchangePending) refuse('unavailable')
    db.prepare('UPDATE managed_bindings SET exchange_connection=NULL,exchange_agent=NULL WHERE run_id=?').run(b.run_id)
  }
  if (hasTable(db, 'managed_dot_reads') && hasTable(db, 'managed_dot_sessions')) pruneDotReads(db, now)
  detachVerifierInTx(db, id, now)
}

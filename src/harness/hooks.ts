import type { WorkHooks } from '../core/work.ts'
import { expireManagedApprovals } from './managed-records.ts'
import { reconcileManagedBindings } from './managed-store.ts'
import { checkDeletionSchema, deletionState, removeManaged } from './remove-connection.ts'
import { finishManagedCall, managedCurrent, managedJob, managedTick, managedWorkerCurrent,
  onManagedCallAdmitted, onWorkerInterrupted } from './managed-mcp.ts'

export const hooks: WorkHooks = {
  admit: onManagedCallAdmitted,
  current: managedCurrent,
  workerCurrent: managedWorkerCurrent,
  monitor(db, id, key) {
    db.prepare('UPDATE managed_activity SET monitor_key=? WHERE id=?').run(key, id)
  },
  finish: finishManagedCall,
  job: managedJob,
  interrupted: onWorkerInterrupted,
  tick: managedTick,
  expireApprovals: expireManagedApprovals,
  reconcile: reconcileManagedBindings,
  checkDeletionSchema,
  deletionState,
  removeConnection: removeManaged,
}

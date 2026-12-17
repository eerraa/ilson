// Owner management may inspect an existing home, never initialize it.
// Keep the callers' distinct refusal statuses for non-files and incompatible schemas.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { homePath, transaction } from './state.ts'

export class Refused extends Error {}
export function refuse(reason: string): never { throw new Refused(reason) }
type Unavailable = 'inactive' | 'unavailable'

export function openManagement(apply: boolean, unavailable: Unavailable) {
  const path = join(homePath(), 'state.db')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) refuse('uninitialized')
  if (!file.isFile()) refuse(unavailable)
  return new DatabaseSync(path, { readOnly: !apply, timeout: 5000 })
}

export function checkManagement(db: DatabaseSync, unavailable: Unavailable) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) refuse('uninitialized')
  if (version !== 5) refuse(unavailable)
}

// Synchronous snapshots only. Catalog review spans async work and checks
// the schema again under program()'s own transaction before applying.
export function withManagement<T>(apply: boolean, unavailable: Unavailable, action: (db: DatabaseSync) => T): T {
  const db = openManagement(apply, unavailable)
  const run = () => {
    checkManagement(db, unavailable)
    return action(db)
  }
  try {
    if (apply) return transaction(db, run)
    db.exec('BEGIN')
    return run()
  } finally { db.close() }
}

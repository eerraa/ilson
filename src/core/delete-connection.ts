// Owner-only removal of one connection and every record kept for it in state.db.
// Runs inside the owner's reviewed write transaction. Global settings, the client
// registration (reusable by a later enrollment) and other connections stay as they are.
// Files kept for the connection are queued for removal here and removed after the commit.
import type { DatabaseSync } from 'node:sqlite'
import { callKeys } from './last-calls.ts'
import { queueCleanup } from '../connection-cleanup.ts'
import { refuse } from '../management-state.ts'
import { hash } from '../state.ts'
import { hasColumn, hasTable } from './schema.ts'
import { setTunnelKey, stateKey } from './tunnel.ts'
import { workHooks } from './work.ts'

// Tables that store rows under the connection UUID. Only the v5 base tables always exist.
const byId = ['tokens', 'attempts', 'grants', 'execution_policy', 'connection_sync', 'project_guidance',
  'policy_approvals', 'grant_stops']
// The task monitor stores the 12-character connection key instead.
const byKey = ['manager_tasks']
// Read into the review. Tokens, attempts, approvals and clock readings change on their own and are not.
const reviewed = ['execution_policy', 'connection_sync', 'project_guidance', 'grant_stops']
// Monotonic clock readings advance on every permission check, and calls and the state of a tunnel change by themselves.
const clock = ['wall:', 'tick:', 'deadline:', stateKey, ...callKeys]

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"'

// Keys in flags and numbers name a connection by UUID as 'kind:<id>/<agent>...' or 'kind:<id>'.
// Global keys never carry a connection UUID.
const ownedKeys = "(instr(name, ':' || ?1 || '/') > 0 OR (length(name) > length(?1) + 1 AND substr(name, -(length(?1) + 1)) = ':' || ?1))"

// Every table that can hold a row of this connection must be one this module removes rows from.
// An unknown schema variant is refused instead of guessed at.
function tables(db: DatabaseSync, id: string) {
  const found: string[] = []
  for (const table of [...byId, ...byKey]) {
    if (!hasTable(db, table)) continue
    if (!hasColumn(db, table, 'connection')) refuse('unavailable')
    found.push(table)
  }
  if (hasTable(db, 'managed_bindings')) {
    workHooks().checkDeletionSchema(db)
    found.push('managed_bindings')
  }
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all()
  for (const row of names) {
    const table = String(row.name)
    if (table === 'connections' || found.includes(table)) continue
    const references = db.prepare('SELECT "from" AS col FROM pragma_foreign_key_list(?) WHERE lower("table")=\'connections\'').all(table)
    for (const reference of references) {
      if (db.prepare(`SELECT 1 FROM ${quote(table)} WHERE ${quote(String(reference.col))}=? LIMIT 1`).get(id))
        refuse('unavailable')
    }
  }
  return found
}

// Stored state the review binds to besides the connection row, its grants and its tasks.
export function deletionState(db: DatabaseSync, id: string) {
  const found = tables(db, id)
  const rows = Object.fromEntries(reviewed.filter(table => found.includes(table)).map(table =>
    [table, db.prepare(`SELECT * FROM ${quote(table)} WHERE connection=? ORDER BY rowid`).all(id)]))
  if (found.includes('managed_bindings')) {
    rows.managed_bindings = workHooks().deletionState(db, id)
  }
  const flags = db.prepare(`SELECT name FROM flags WHERE ${ownedKeys} ORDER BY name`).all(id).map(row => String(row.name))
  const numbers = db.prepare(`SELECT name,value FROM numbers WHERE ${ownedKeys} ORDER BY name`).all(id)
    .filter(row => !clock.some(prefix => String(row.name).startsWith(prefix)))
  return { rows, flags, numbers }
}

export function deleteConnection(db: DatabaseSync, id: string) {
  if (!db.isTransaction) throw new Error('No open transaction')
  const found = tables(db, id)
  const key = hash(id).slice(0, 12)
  queueCleanup(db, id)
  try {
    if (found.includes('managed_bindings')) workHooks().removeConnection(db, id)
    // Rows that refer to the connection go first, so the foreign keys hold at every step.
    for (const table of byId) if (found.includes(table)) db.prepare(`DELETE FROM ${quote(table)} WHERE connection=?`).run(id)
    for (const table of byKey) if (found.includes(table)) db.prepare(`DELETE FROM ${quote(table)} WHERE connection=?`).run(key)
    db.prepare(`DELETE FROM flags WHERE ${ownedKeys}`).run(id)
    db.prepare(`DELETE FROM numbers WHERE ${ownedKeys}`).run(id)
    setTunnelKey(db, id, null)
    if (db.prepare('DELETE FROM connections WHERE id=?').run(id).changes !== 1) refuse('changed')
  } catch (error) {
    // A row of an unknown table still refers to one of these. The caller's transaction rolls back.
    if ((Number((error as { errcode?: unknown }).errcode) & 0xff) === 19) refuse('unavailable')
    throw error
  }
}

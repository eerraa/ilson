import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export type Choice = 'pending' | 'allow' | 'ignore'
export type GuidanceRow = { id:string, path:string, digest:string, state:Choice, updated:number }

function installed(db:DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_guidance'").get()
}

export function pendingGuidance(db:DatabaseSync, connection:string) {
  if (!installed(db)) return 0
  return Number(db.prepare("SELECT COUNT(*) AS n FROM project_guidance WHERE connection=? AND state='pending'").get(connection)!.n)
}

export function clearGuidance(db:DatabaseSync, connection:string) {
  if (installed(db)) db.prepare('DELETE FROM project_guidance WHERE connection=?').run(connection)
}

// Explicit automatic delivery supersedes the individual file decision. When it is
// switched off, rediscovery must not silently restore an old approval.
export function supersedeGuidance(db:DatabaseSync, connection:string, folders:string[]) {
  if (!folders.length || !installed(db)) return
  const remove=db.prepare('DELETE FROM project_guidance WHERE connection=? AND path=?')
  for (const folder of folders) remove.run(connection,join(folder,'AGENTS.md'))
}

export function guidanceRows(db:DatabaseSync, connection:string) {
  if (!installed(db)) return []
  return db.prepare("SELECT id,path,digest,state,updated FROM project_guidance WHERE connection=? ORDER BY state='pending' DESC,updated DESC")
    .all(connection) as GuidanceRow[]
}

// Caller holds a write transaction. No project content, tool arguments or access tokens are persisted.
export function observeGuidance(db:DatabaseSync,connection:string,path:string,digest:string,time:number) {
  if (!installed(db)) db.exec(`CREATE TABLE project_guidance (
    id TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    path TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','allow','ignore')),
    updated INTEGER NOT NULL, UNIQUE(connection,path)) STRICT`)
  const row=db.prepare('SELECT id,path,digest,state,updated FROM project_guidance WHERE connection=? AND path=?')
    .get(connection,path) as GuidanceRow|undefined
  if (row?.digest===digest) return row
  if (!row && Number(db.prepare('SELECT COUNT(*) AS n FROM project_guidance WHERE connection=?').get(connection)!.n)>=128) return
  const id=randomUUID()
  db.prepare(`INSERT INTO project_guidance VALUES (?,?,?,?,'pending',?)
    ON CONFLICT(connection,path) DO UPDATE SET id=excluded.id,digest=excluded.digest,state='pending',updated=excluded.updated`)
    .run(id,connection,path,digest,time)
  return {id,path,digest,state:'pending' as const,updated:time}
}

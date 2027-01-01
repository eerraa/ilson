import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { hasTable } from './schema.ts'

// The AGENTS.md files found where a connection worked, and which of them the owner keeps from being sent. That choice holds
// for the path, whatever the file says later.
export type GuidanceRow = { id:string, path:string, digest:string, send:boolean }
const listed = 128

export function guidanceRows(db:DatabaseSync, connection:string):GuidanceRow[] {
  if (!hasTable(db, 'project_guidance')) return []
  return db.prepare('SELECT id,path,digest,state FROM project_guidance WHERE connection=? ORDER BY path').all(connection)
    .map(row=>({id:String(row.id),path:String(row.path),digest:String(row.digest),send:row.state!=='ignore'}))
}

export function sendGuidance(db:DatabaseSync, connection:string, id:string, send:boolean) {
  db.prepare('UPDATE project_guidance SET state=? WHERE connection=? AND id=?').run(send ? 'allow' : 'ignore',connection,id)
}

export function clearGuidance(db:DatabaseSync, connection:string) {
  if (hasTable(db, 'project_guidance')) db.prepare('DELETE FROM project_guidance WHERE connection=?').run(connection)
}

// Lists a file and says whether it may be sent. Caller holds a write transaction. No project content, tool arguments or
// access tokens are persisted. The table keeps the shape it has in existing homes; only 'ignore' has a meaning.
export function observeGuidance(db:DatabaseSync,connection:string,path:string,digest:string,time:number) {
  if (!hasTable(db, 'project_guidance')) db.exec(`CREATE TABLE project_guidance (
    id TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    path TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','allow','ignore')),
    updated INTEGER NOT NULL, UNIQUE(connection,path)) STRICT`)
  const row=db.prepare('SELECT digest,state FROM project_guidance WHERE connection=? AND path=?').get(connection,path)
  if (!row) makeRoom(db,connection)
  if (row?.digest!==digest) db.prepare(`INSERT INTO project_guidance VALUES (?,?,?,?,'allow',?)
    ON CONFLICT(connection,path) DO UPDATE SET digest=excluded.digest,updated=excluded.updated`)
    .run(randomUUID(),connection,path,digest,time)
  return row?.state!=='ignore'
}

// Files that are gone, for example with their worktree, and the oldest ones leave a full list. The owner's choices stay.
function makeRoom(db:DatabaseSync,connection:string) {
  const sent=db.prepare("SELECT id,path FROM project_guidance WHERE connection=? AND state<>'ignore' ORDER BY updated DESC").all(connection)
  if (sent.length<listed) return
  const remove=db.prepare('DELETE FROM project_guidance WHERE id=?')
  let kept=0
  for (const {id,path} of sent) if (kept===listed-1 || !existsSync(String(path))) remove.run(id!); else kept++
}

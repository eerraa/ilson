import type { DatabaseSync } from 'node:sqlite'
import { hasTable } from './schema.ts'

// A client such as ChatGPT keeps the tool descriptions it once read until its user refreshes them. The notes in them (policy,
// guide, MCP servers, skills) are the owner's settings and change more often. So the last notes each connection read are
// remembered by their hash, and a worker whose client has older ones gets the current notes with a result.
const table = 'listed_notes'

export function rememberListed(db:DatabaseSync, connection:string, digest:string, time:number) {
  if (!hasTable(db,table)) db.exec(`CREATE TABLE ${table} (connection TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
    digest TEXT NOT NULL, updated INTEGER NOT NULL) STRICT`)
  db.prepare(`INSERT INTO ${table} VALUES (?,?,?)
    ON CONFLICT(connection) DO UPDATE SET digest=excluded.digest,updated=excluded.updated`).run(connection,digest,time)
}

// Nothing for a connection that has not read its tools yet: what its client holds is unknown.
export function listedDigest(db:DatabaseSync, connection:string) {
  if (!hasTable(db,table)) return
  const row=db.prepare(`SELECT digest FROM ${table} WHERE connection=?`).get(connection)
  return row && String(row.digest)
}

// Moving the connections of this home to another public address, and back again while the move is open.
// A sign-in belongs to the address it was made at. So a move keeps every connection with its ID, permissions and records,
// sets its sign-ins aside and leaves it to the owner to reconnect each one. Set aside means a kind of token that neither
// /mcp nor /token reads; nothing else has to know about it. The database is the authority: config.json is written inside
// the same transaction, and if only one of the two survives a crash, the server refuses to start until the owner decides.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isHostVerifier } from './core/grant-life.ts'
import { refuse } from './management-state.ts'
import { homePath, openMove, pinned } from './state.ts'

const pin = (db: DatabaseSync, address: string) => db.prepare('INSERT OR REPLACE INTO issuer VALUES (1,?)').run(address)

// A last resort by hand, apart from "undo": the state as it was before the move. Read through a connection of its own,
// which does not see what the open transaction has written.
function backup() {
  const home = homePath(), folder = join(home, 'backups', new Date().toISOString().replace(/[:.]/g, '-') + '-address')
  mkdirSync(folder, { recursive:true })
  const db = new DatabaseSync(join(home, 'state.db'), { readOnly:true, timeout:5000 })
  try { db.prepare('VACUUM INTO ?').run(join(folder, 'state.db')) } finally { db.close() }
  // The key of a tunnel is not kept in a copy: deleting its connection has to remove it everywhere.
  const copy = new DatabaseSync(join(folder, 'state.db'))
  try { copy.exec('PRAGMA secure_delete=ON; UPDATE connections SET tunnel_key=NULL WHERE tunnel_key IS NOT NULL') } finally { copy.close() }
  const config = join(home, 'config.json')
  if (existsSync(config)) copyFileSync(config, join(folder, 'config.json'))
}

export function startMove(db: DatabaseSync, next: string) {
  try { backup() } catch { refuse('backup') }
  db.exec('CREATE TABLE IF NOT EXISTS address_move (id INTEGER PRIMARY KEY CHECK(id=1), previous TEXT NOT NULL, next TEXT NOT NULL) STRICT')
  db.prepare('INSERT INTO address_move VALUES (1,?,?)').run(pinned(db)!, next)
  // A code given out at the old address could otherwise still be exchanged at the new one.
  db.exec('DELETE FROM attempts')
  db.exec("UPDATE tokens SET kind='held-' || kind")
  db.exec(`UPDATE connections SET held_client=client WHERE NOT revoked AND NOT ${isHostVerifier('connections.id')}`)
  pin(db, next)
}

// Back to the address before, with the sign-ins it had. Connections made since stay, but have to sign in there.
export function undoMove(db: DatabaseSync) {
  const { previous } = openMove(db)!
  db.exec('DELETE FROM attempts')
  db.exec("DELETE FROM tokens WHERE kind NOT LIKE 'held-%'")
  db.exec('UPDATE tokens SET kind=substr(kind,6)')
  db.exec('UPDATE connections SET client=held_client WHERE held_client IS NOT NULL')
  closeMove(db)
  pin(db, previous)
  return previous
}

export function finishMove(db: DatabaseSync) {
  db.exec("DELETE FROM tokens WHERE kind LIKE 'held-%'")
  closeMove(db)
}

function closeMove(db: DatabaseSync) {
  db.exec('UPDATE connections SET held_client=NULL WHERE held_client IS NOT NULL')
  db.exec('DELETE FROM address_move')
}

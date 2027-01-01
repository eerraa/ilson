import type { DatabaseSync } from 'node:sqlite'
import type { Ceiling } from '../state.ts'
import { OwnerError } from './owner-error.ts'

// Keep v5 homes readable. A distant timestamp alone never authorizes perpetual access.
export const untilRevoked = 253402300799000
export const lastingKey = (id:string, agent:string) => 'lasting:' + id + '/' + agent
export const editionKey = (id:string, agent:string) => 'edition:' + id + '/' + agent

// A local verifier's connection. It never signs in over OAuth, never reaches MCP over HTTP and never
// appears in lists shared with other products. Every query that must tell it apart uses these.
export const verifierKey = (id:string) => 'host-verifier:' + id
export const hostVerifier = (db:DatabaseSync, id:string) =>
  !!db.prepare('SELECT 1 FROM flags WHERE name=?').get(verifierKey(id))
// The same as an SQL condition on a column that holds a connection ID. Never pass it a value.
export const isHostVerifier = (column:string) => `EXISTS (SELECT 1 FROM flags WHERE name='${verifierKey('')}'||${column})`
export const hasHostVerifier = (db:DatabaseSync) =>
  !!db.prepare(`SELECT 1 FROM flags WHERE name GLOB '${verifierKey('*')}'`).get()

type Managed = 'trust' | 'full'
const special = (id:string, agent:string, kind:Managed) => kind + ':' + id + '/' + agent

export function setLasting(db:DatabaseSync, id:string, agent:string, lasting:boolean) {
  if (lasting) db.prepare('INSERT OR IGNORE INTO flags VALUES (?)').run(lastingKey(id,agent))
  else db.prepare('DELETE FROM flags WHERE name IN (?,?,?)')
    .run(lastingKey(id,agent), special(id,agent,'full'), special(id,agent,'trust'))
}

// An edit retains the public ID but never reuses a worker, journal or script store.
function advanceEdition(db:DatabaseSync,id:string,agent:string) {
  db.prepare('INSERT INTO numbers VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value=value+1')
    .run(editionKey(id, agent))
}

export function rotateGrant(db:DatabaseSync, id:string, agent:string, keep?:Managed) {
  advanceEdition(db,id,agent)
  for (const kind of ['full','trust'] as const) {
    if (kind !== keep) db.prepare('DELETE FROM flags WHERE name=?').run(special(id,agent,kind))
  }
  const prefix = 'programs:' + id + '/' + agent + ':'
  db.prepare('DELETE FROM flags WHERE substr(name,1,?)=?').run(prefix.length,prefix)
}

export function managedAgents(db:DatabaseSync, id:string, kind:Managed) {
  return db.prepare("SELECT agent,root FROM grants WHERE connection=? AND NOT ended AND expires=? AND write=1 AND commands=? AND " +
    "EXISTS (SELECT 1 FROM flags WHERE name=? || agent) AND EXISTS (SELECT 1 FROM flags WHERE name=? || agent) ORDER BY rowid")
    .all(id,untilRevoked,kind==='full'?'all':'none',special(id,'',kind),lastingKey(id,'')) as {agent:string,root:string}[]
}

// Called inside the owner's reviewed transaction, including before the OAuth
// redirect has finished. Permission still requires activation and a live ceiling.
export function issueManaged(db:DatabaseSync,id:string,agent:string,folder:Ceiling['folders'][number],
                             kind:Managed,time:number,edit:boolean) {
  const row=db.prepare('SELECT ceiling FROM connections WHERE id=? AND NOT revoked').get(id)
  if (!row) throw new Error('Inactive connection')
  const ceiling:Ceiling=JSON.parse(String(row.ceiling))
  if (!ceiling.write || (kind==='full' && ceiling.commands!=='all') ||
      !ceiling.folders.some(f=>f.path===folder.path && f.dev===folder.dev && f.ino===folder.ino))
    throw new OwnerError('Outside ceiling', 'outside_ceiling')
  if (edit) {
    if (!managedAgents(db,id,kind).some(g=>g.agent===agent)) throw new OwnerError('Inactive preset', 'preset_inactive')
    // All commands can have selected catalogs. A move must keep their original bindings.
    db.prepare('UPDATE grants SET root=?,dev=?,ino=?,created=?,journal=0 WHERE connection=? AND agent=?')
      .run(folder.path,folder.dev,folder.ino,time,id,agent)
    advanceEdition(db,id,agent)
  } else {
    db.prepare("INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires) VALUES (?,?,?,?,?,1,?,'[]',?,?)")
      .run(id,agent,folder.path,folder.dev,folder.ino,kind==='full'?'all':'none',time,untilRevoked)
    setLasting(db,id,agent,true)
    db.prepare('INSERT INTO flags VALUES (?)').run(special(id,agent,kind))
  }
}

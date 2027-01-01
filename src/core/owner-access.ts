// Owner operations shared by the CLI and the management UI.
// The caller owns the surrounding transaction, except program(), which opens its own.
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { agentPattern, allowed, binding, checkedPath, grantRows, isInterpreter, recordClock, renewalBlock, planRetirements } from '../grants.ts'
import { enrolling, enrollment, requestId, transaction, type Ceiling } from '../state.ts'
import { clearSync } from './sync-store.ts'
import { setTunnelKey } from './tunnel.ts'
import { clearGuidance } from './guidance-store.ts'
import { readPolicy, resetPolicy } from './policy-store.ts'
import { rotateGrant, setLasting, untilRevoked } from './grant-life.ts'
import { check } from './owner-error.ts'
import { catalogLabel, isCatalogProgram } from '../worker/catalog-program.ts'

export function checkCommands(commands: unknown, write: boolean): asserts commands is Ceiling['commands'] {
  check(commands === 'none' || commands === 'named' || commands === 'all', 'Unknown commands setting')
  check(commands !== 'all' || write, '--commands all requires --write')
}

export function liveConnection(db: DatabaseSync, key: string) {
  const rows = db.prepare('SELECT id,ceiling FROM connections WHERE (id=? OR label=?) AND activated AND NOT revoked')
    .all(key, key)
  check(rows.length === 1, 'Expected one live, activated connection')
  return rows[0]!
}

export function pendingAttempt(db: DatabaseSync, request: string, time: number) {
  const row = db.prepare("SELECT attempt_hash,client FROM attempts WHERE status='pending' AND expires>?").all(time)
    .find(row => requestId(String(row.attempt_hash)) === request)
  check(row, 'No open request with that ID. Run approvals with this CLI, compare the number with the sign-in page and copy the request ID. If the request expired, open enrollment again and restart sign-in.')
  return { attempt: String(row.attempt_hash), client: row.client! }
}

// Compute once per transaction so the manager can check the exact list before any write.
export function planCeiling(db: DatabaseSync, connection: string, ceiling: Ceiling) {
  check(!readPolicy(db,connection),'Disable the connection policy before changing its scope')
  const retirements = planRetirements(db, connection, ceiling)
  return {
    affected:retirements.affected,
    commit() {
      const result = db.prepare('UPDATE connections SET ceiling=? WHERE id=? AND activated AND NOT revoked')
        .run(JSON.stringify(ceiling), connection)
      check(result.changes === 1, 'Expected one live, activated connection')
      retirements.commit()
    },
  }
}

export function planRelabel(db: DatabaseSync, id: string, previous: string, label: string) {
  if (db.prepare('SELECT 1 FROM connections WHERE (label=? OR id=?) AND NOT revoked').get(label, label)) return null
  return () => {
    const result = db.prepare('UPDATE connections SET label=? WHERE id=? AND label=? AND activated AND NOT revoked')
      .run(label, id, previous)
    check(result.changes === 1, 'Expected one live connection with the current label')
    return 'Connection relabeled'
  }
}

// Called in the owner's write transaction. The revoke_grants trigger ends outstanding grants.
export function revokeConnection(db: DatabaseSync, id: string) {
  const result = db.prepare('UPDATE connections SET revoked=1 WHERE id=? AND NOT revoked').run(id)
  check(result.changes === 1, 'Unknown or revoked connection')
  setTunnelKey(db, id, null)
  resetPolicy(db,id)
  clearGuidance(db,id)
  clearSync(db,id)
  db.prepare('DELETE FROM tokens WHERE connection=?').run(id)
}

// Called inside the owner's transaction after checking the label and canonical folders.
export function approveConnection(db: DatabaseSync, request: string, label: string, ceiling: Ceiling, time: number) {
  check(enrolling(db, time), 'No open enrollment window')
  const { attempt, client } = pendingAttempt(db, request, time)
  const id = randomUUID()
  db.prepare('INSERT INTO connections (id,client,label,ceiling) VALUES (?,?,?,?)')
    .run(id, client, label, JSON.stringify(ceiling))
  db.prepare("UPDATE attempts SET status='approved', connection=? WHERE attempt_hash=?").run(id, attempt)
  enrollment(db)
  return id
}

// Attaches a request to a connection the owner chose instead of making a new one. The connection keeps everything else;
// a sign-in it still has ends here. Inside the owner's transaction.
export function reconnect(db: DatabaseSync, request: string, id: string, time: number) {
  check(enrolling(db, time), 'No open enrollment window')
  const { attempt, client } = pendingAttempt(db, request, time)
  // An earlier request allowed for this connection must not finish after this one.
  db.prepare('DELETE FROM attempts WHERE connection=?').run(id)
  db.prepare("DELETE FROM tokens WHERE connection=? AND kind IN ('access','refresh')").run(id)
  db.prepare('UPDATE connections SET client=? WHERE id=? AND activated AND NOT revoked').run(client, id)
  db.prepare("UPDATE attempts SET status='approved', connection=? WHERE attempt_hash=?").run(id, attempt)
  enrollment(db)
}

// The manager uses the same program checks but must never implicitly retire a grant.
export function program(db: DatabaseSync, args: string[], installation: string, guard?: () => void) {
  const [action, id, name, ...rest] = args
  const separator = rest.indexOf('--')
  const [file, ...fixed] = rest.slice(separator + 1)
  check(id && name && ((action === 'set' && separator >= 0 && file) ||
    (action === 'remove' && !rest.length)), 'Expected program set <id> <name> [--env NAME=VALUE] -- <path> [args...] or program remove <id> <name>')
  const { values } = parseArgs({ args: rest.slice(0, separator), options: { env: { type: 'string', multiple: true } } })
  const env = values.env && Object.fromEntries(values.env.map(pair => {
    const at = pair.indexOf('=')
    check(at > 0 && !pair.includes('\0') && pair.isWellFormed(), 'Expected --env NAME=VALUE')
    return [pair.slice(0, at), pair.slice(at + 1)]
  }))
  return transaction(db, () => {
    guard?.()
    const row = db.prepare('SELECT ceiling FROM connections WHERE id=? AND NOT revoked').get(id)
    check(row, 'Unknown or revoked connection')
    const ceiling: Ceiling = JSON.parse(String(row.ceiling))
    const programs = ceiling.programs.filter(p => p.name !== name)
    if (action === 'set') {
      const path = checkedPath(db, file!, 'program', installation)
      check(!isInterpreter(path) || fixed.some(arg => arg.trim()), 'An interpreter requires fixed arguments')
      const entry = { name, path, args: fixed, env }
      if (guard) check(isCatalogProgram(entry), 'Expected a local catalog binding')
      programs.push(entry)
    } else check(programs.length < ceiling.programs.length, 'No such program')
    const old = ceiling.programs.find(p => p.name === name)
    const changed = old && JSON.stringify(old) !== JSON.stringify(programs.find(p => p.name === name))
    ceiling.programs = programs
    db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify(ceiling), id)
    if (changed && !guard) planRetirements(db, id, ceiling, name).commit()
    return 'Program ' + (action === 'set' ? 'set' : 'removed')
  })
}

function lifetime(value: string | undefined, write: boolean, commands: string) {
  const hours = Number(value ?? 12)
  const longest = write || commands !== 'none' ? 72 : 8760
  check(hours > 0 && hours <= longest && hours * 3600000 >= 1,
    'Expected positive hours up to 72, or up to 8760 without write and commands', 'grant_hours')
  return Math.floor(hours * 3600000)
}

// Preview and apply share all checks. Commit only the freshly computed plan inside a write transaction.
export function planGrant(db: DatabaseSync, [action, key, agent, ...args]: string[], installation: string,
                          options:{edit?:boolean, keepUntil?:number, persistent?:boolean} = {}) {
  const { values } = parseArgs({ args, options: {
    folder: { type: 'string' }, write: { type: 'boolean' }, commands: { type: 'string' },
    program: { type: 'string', multiple: true }, catalog: { type: 'string', multiple: true }, hours: { type: 'string' },
  } })
  check(key && agent && agentPattern.test(agent),
    'Expected a connection and an agent id of 1 to 40 lower-case letters, digits or hyphens')
  const live = liveConnection(db, key)
  const connection = String(live.id)
  if (action !== 'end') check(!readPolicy(db,connection),'Disable the connection policy before changing its grants')
  if (action === 'end') {
    check(!Object.keys(values).length, 'Expected grant end <connection> <agent>')
    const [row] = grantRows(db, connection, agent)
    check(row && (!row.ended || row.reason === 'expired'), 'No open grant', 'grant_missing')
    return { row, previous: row, duration: 0, commit() {
      db.prepare("UPDATE grants SET ended=1, reason='ended by owner' WHERE connection=? AND agent=?")
        .run(connection, agent)
      return 'Grant ended'
    } }
  }
  if (action === 'renew') {
    check(Object.keys(values).every(k => k === 'hours'), 'Expected grant renew <connection> <agent> [--hours N]')
    const [row] = grantRows(db, connection, agent)
    check(row, 'Unknown grant', 'grant_missing')
    const blocked = renewalBlock(db, row, installation)
    check(!blocked, 'Cannot renew: ' + blocked, 'grant_not_renewable')
    const duration = lifetime(values.hours, !!row.write, row.commands)
    return { row, previous: row, duration, commit(time: number) {
      const expires = time + duration
      setLasting(db,connection,agent,false)
      recordClock(db, connection, agent, time, expires)
      db.prepare('UPDATE grants SET expires=?, ended=0, reason=NULL WHERE connection=? AND agent=?')
        .run(expires, connection, agent)
      return 'Renewed ' + connection + '/' + agent + ' until ' + new Date(expires).toISOString()
    } }
  }
  const { folder, write = false, program = [], catalog = [] } = values
  const commands = values.commands ?? (catalog.length ? 'named' : 'none')
  const programs = [...program, ...catalog.map(label => 'catalog-' + label)]
  check(action === 'add' && folder, 'Expected grant add <connection> <agent> --folder <path>')
  const existing = db.prepare('SELECT ended,expires FROM grants WHERE connection=? AND agent=?').get(connection,agent)
  if (options.edit) {
    check(existing && !existing.ended && (options.keepUntil === undefined || options.keepUntil === existing.expires),
      'No open grant', 'grant_missing')
  } else check(!existing && options.keepUntil === undefined, 'Agent id already used in this connection', 'grant_exists')
  checkCommands(commands, write)
  check(!program.length || commands === 'named', 'Use --program with --commands named')
  check(commands !== 'named' || programs.length, 'Use --program or --catalog with --commands named')
  check(!catalog.length || commands !== 'none', 'Catalogs require named or all commands')
  check(new Set(programs).size === programs.length, 'Duplicate program or catalog')
  const duration = lifetime(values.hours, write, commands)
  const root = checkedPath(db, folder, 'folder', installation)
  const ceiling: Ceiling = JSON.parse(String(live.ceiling))
  for (const label of catalog) {
    const entry = ceiling.programs.find(p => p.name === 'catalog-' + label)
    check(catalogLabel.test(label) && entry && isCatalogProgram(entry), 'Expected a registered catalog label')
  }
  check(allowed(ceiling, { root, write, commands, programs }), 'Outside ceiling', 'outside_ceiling')
  const { dev, ino } = statSync(root, { bigint: true })
  const row = { root, dev: String(dev), ino: String(ino), write: +write, commands, programs: JSON.stringify(programs) } as const
  return { row, duration, commit(time: number) {
    const expires = options.keepUntil ?? (options.persistent ? untilRevoked : time + duration)
    const lasting = expires === untilRevoked
    if (options.edit) {
      rotateGrant(db,connection,agent,!lasting || !write ? undefined : commands==='all' ? 'full' : commands==='none' ? 'trust' : undefined)
      const changed=db.prepare('UPDATE grants SET root=?,dev=?,ino=?,write=?,commands=?,programs=?,created=?,expires=?,journal=0 ' +
        'WHERE connection=? AND agent=? AND NOT ended')
        .run(root,row.dev,row.ino,+write,commands,row.programs,time,expires,connection,agent)
      check(changed.changes===1,'No open grant','grant_missing')
    } else {
      db.prepare('INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(connection,agent,root,row.dev,row.ino,+write,commands,row.programs,time,expires)
    }
    if (programs.length) db.prepare('INSERT INTO flags VALUES (?)').run(binding(connection, agent, programs, ceiling))
    if (lasting || options.edit) setLasting(db,connection,agent,lasting)
    if (!lasting && options.keepUntil === undefined) recordClock(db,connection,agent,time,expires)
    return 'Granted ' + connection + '/' + agent
  } }
}

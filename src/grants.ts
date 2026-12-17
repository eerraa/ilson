import type { BigIntStats } from 'node:fs'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { config, hash, home, transaction } from './state.ts'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Ceiling } from './state.ts'
import { isCatalogProgram } from './worker/catalog-program.ts'

// The grants table checks the same. An id of letters and digits alone is also a valid madang label.
export const agentPattern = /^[a-z0-9-]{1,40}$/
// The exact form randomUUID() issues. Commands for one participant never accept a label.
export const connectionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function absolute(path: string) {
  check(isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]|^\\\\/i.test(path)),
    'An absolute path is required')
  return resolve(path)
}

// Compare canonical ancestors by volume and file id, including aliases of the same folder.
function contains(root: string, path: string, stat: (path: string) => BigIntStats) {
  const target = stat(root)
  for (;;) {
    const dir = stat(path)
    if (dir.dev === target.dev && dir.ino === target.ino) return true
    if (dirname(path) === path) return false
    path = dirname(path)
  }
}

function canonical(value: string) {
  return realpathSync.native(absolute(value))
}

// A listing repeats the same clock, proof and live-ceiling queries for each open grant.
// Share only compiled SQL and read-only decodings of identical JSON within that command.
// Each get/run/iterate still observes its own inputs; never cache rows or filesystem checks.
export class GrantListing {
  readonly #db: DatabaseSync
  readonly #statements = new Map<string, StatementSync>()
  readonly #parsed = new Map<string, unknown>()

  constructor(db: DatabaseSync) { this.#db = db }

  prepare(sql: string) {
    let statement = this.#statements.get(sql)
    if (!statement) {
      statement = this.#db.prepare(sql)
      this.#statements.set(sql, statement)
    }
    return statement
  }

  static decode<T>(db: GrantQueries, source: string): T {
    if (!(db instanceof GrantListing)) return JSON.parse(source)
    let value = db.#parsed.get(source)
    if (value === undefined) {
      value = JSON.parse(source)
      db.#parsed.set(source, value)
    }
    return value as T
  }
}

type GrantQueries = DatabaseSync | GrantListing

export function checkedPath(db: GrantQueries, value: string, kind: 'folder' | 'program',
                            installation = resolve(import.meta.dirname, '..')) {
  // Share only exact canonical spellings, only during this evaluation.
  const seen = new Map<string, BigIntStats>()
  function identity(path: string) {
    const cached = seen.get(path)
    if (cached) return cached
    const stat = statSync(path, { bigint: true })
    seen.set(path, stat)
    return stat
  }
  function overlap(a: string, b: string) {
    return contains(a, b, identity) || contains(b, a, identity)
  }
  const path = canonical(value)
  const stat = identity(path)
  if (kind === 'folder') {
    check(stat.isDirectory(), 'Expected an existing folder')
    const { shells, protectedFolders } = config(undefined, false)
    const folders = [home(), installation, dirname(process.execPath), ...protectedFolders]
    for (const shell of Object.values(shells)) if (shell) folders.push(dirname(shell))
    for (const entry of folders) check(!overlap(canonical(entry), path), 'Overlap with a protected folder')
  } else check(stat.isFile(), 'Expected an existing program file')
  for (const row of db.prepare('SELECT ceiling FROM connections WHERE NOT revoked').iterate()) {
    const ceiling: Ceiling = GrantListing.decode(db, String(row.ceiling))
    if (kind === 'folder') {
      for (const program of ceiling.programs) {
        let folder
        try { folder = canonical(dirname(program.path)) } catch { continue }
        check(!overlap(path, folder), 'Overlap with a named program folder')
      }
    } else {
      for (const folder of ceiling.folders) {
        check(!overlap(canonical(folder.path), dirname(path)), 'Program overlaps a ceiling folder')
      }
    }
  }
  return path
}

export function ceilingFolder(db: DatabaseSync, value: string, installation: string) {
  const path = checkedPath(db, value, 'folder', installation)
  const { dev, ino } = statSync(path, { bigint: true })
  return { path, dev: String(dev), ino: String(ino) }
}

function protectedRoot(db: DatabaseSync, root: string) {
  try {
    return checkedPath(db, root, 'folder') !== root
  } catch {
    return true
  }
}

type Rights = {
  root: string, write: boolean, commands: Ceiling['commands'], programs: string[]
}

export function allowed(ceiling: Ceiling, rights: Rights) {
  // Both paths were canonicalized at issue. Keep case for case-sensitive NTFS folders.
  if (!ceiling.folders.some(({ path, dev, ino }) => {
    if (!path || (rights.root !== path && !rights.root.startsWith(path.endsWith(sep) ? path : path + sep))) return false
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    return stat && String(stat.dev) === dev && String(stat.ino) === ino
  })) return false
  if (rights.write && !ceiling.write) return false
  if (rights.commands === 'all' && (!rights.write || ceiling.commands !== 'all')) return false
  if (rights.commands === 'named' && ceiling.commands === 'none') return false
  if (rights.commands === 'none' && rights.programs.length) return false
  return rights.programs.every(name => ceiling.programs.some(p =>
    p.name === name && (rights.commands === 'named' || isCatalogProgram(p))))
}

type Row = {
  connection: string, agent: string, reason: string | null,
  root: string, dev: string, ino: string, write: number, commands: Rights['commands'],
  programs: string, created: number, expires: number, ended: number, ceiling: string, activated: number, revoked: number,
  journal: number
}

// Every row, one connection's rows, or one agent's row. The scoped reads use the primary key
// index and never visit another connection's rows. Listings keep issue order.
export function grantRows(db: DatabaseSync, connection?: string, agent?: string) {
  const sql = 'SELECT g.*,c.ceiling,c.activated,c.revoked FROM grants g JOIN connections c ON c.id=g.connection'
  return (!connection ? db.prepare(sql + ' ORDER BY g.rowid').all() :
    agent === undefined ? db.prepare(sql + ' WHERE g.connection=? ORDER BY g.rowid').all(connection) :
    db.prepare(sql + ' WHERE g.connection=? AND g.agent=?').all(connection, agent)) as Row[]
}

// Store auxiliary proofs in the v5 key/value tables. Opening a v5 file never
// backfills definitions from today's policy, which may differ from the approved one.
export function binding(connection: string, agent: string, programs: string[], ceiling: Ceiling) {
  const definitions = programs.map(name => ceiling.programs.find(p => p.name === name))
  return 'programs:' + connection + '/' + agent + ':' + hash(JSON.stringify(definitions))
}

export function verified(db: GrantQueries, row: Pick<Row, 'connection' | 'agent' | 'commands'>, programs: string[], ceiling: Ceiling) {
  if (!programs.length) return row.commands !== 'named'
  return !!db.prepare('SELECT 1 FROM flags WHERE name=?').get(binding(row.connection, row.agent, programs, ceiling))
}

// On Windows hrtime uses the system performance counter, shared by the CLI
// and router. The wall high-water mark catches rollback across process restarts.
// Neither a stalled wall clock nor a forward jump can increase the time left.
const ticks = () => Number(process.hrtime.bigint() / 1000000n)

export function recordClock(db: GrantQueries, connection: string, agent: string, now: number, expires: number,
                            tick = ticks(), deadline = Infinity) {
  const key = connection + '/' + agent
  db.prepare('INSERT OR REPLACE INTO numbers VALUES (?,?),(?,?),(?,?)').run(
    'wall:' + key, now, 'tick:' + key, tick, 'deadline:' + key, Math.min(deadline, tick + expires - now))
}

export type ClockRow = Pick<Row, 'connection' | 'agent' | 'created' | 'expires' | 'write' | 'commands'>

// Permission checks and ordinary listings advance the clock in their write transaction.
// Only the informational, read-only inventory opts out of recording observations.
export function expired(db: GrantQueries, row: ClockRow, now: number, advanceClock = true) {
  if (now >= row.expires) return true
  const key = row.connection + '/' + row.agent
  const { wall, previous, deadline } = db.prepare(`SELECT
    (SELECT value FROM numbers WHERE name=?) AS wall,
    (SELECT value FROM numbers WHERE name=?) AS previous,
    (SELECT value FROM numbers WHERE name=?) AS deadline`).get('wall:' + key, 'tick:' + key, 'deadline:' + key) as
    { wall: number | null, previous: number | null, deadline: number | null }
  const tick = ticks()
  if (wall === null && previous === null && deadline === null) {
    // Legacy rows have an absolute expiry and creation time only.
    if (now < row.created || row.expires - now > (row.write || row.commands !== 'none' ? 72 : 8760) * 3600000) return true
  } else if (wall === null || previous === null || deadline === null ||
      now < wall || tick < previous || tick >= deadline) return true
  if (advanceClock && now !== wall) recordClock(db, row.connection, row.agent, now, row.expires, tick, deadline ?? Infinity)
  return false
}

// Only a clock expiry is reversible. Never adopt a replacement folder or a new journal.
export function renewalBlock(db: GrantQueries, row: Row, installation: string) {
  if (row.revoked) return 'connection revoked'
  if (!row.activated) return 'connection inactive'
  if (row.ended && row.reason !== 'expired') return row.reason ?? 'grant ended'
  if (row.journal < 0 || (row.journal && !existsSync(join(home(), 'agents', row.connection, row.agent, 'journal.db')))) {
    return 'journal unavailable'
  }
  const { root, commands } = row
  try {
    const ceiling: Ceiling = GrantListing.decode(db, row.ceiling)
    const programs: string[] = GrantListing.decode(db, row.programs)
    if (!verified(db, row, programs, ceiling)) return 'unverified named program. Approve a new agent id'
    if (!allowed(ceiling, { root, commands, write: !!row.write, programs })) {
      return 'outside ceiling'
    }
    const stat = statSync(root, { bigint: true })
    if (String(stat.dev) !== row.dev || String(stat.ino) !== row.ino ||
        checkedPath(db, root, 'folder', installation) !== root) return 'folder changed'
  } catch { return 'protected or unavailable folder' }
  return null
}

export function planRetirements(db: DatabaseSync, connection: string, ceiling: Ceiling, changedProgram?: string) {
  const rows = db.prepare("SELECT * FROM grants WHERE connection=? AND (NOT ended OR reason='expired') ORDER BY agent").all(connection)
  const affected: { agent:string, reason:string }[] = []
  for (const row of rows) {
    const programs: string[] = JSON.parse(String(row.programs))
    const reason = changedProgram && programs.includes(changedProgram) ? 'named program changed' :
      !allowed(ceiling, { root: String(row.root), write: !!row.write, commands: row.commands as Rights['commands'],
        programs }) ? 'outside ceiling' : undefined
    if (reason) affected.push({ agent:String(row.agent), reason })
  }
  return {
    affected,
    commit() {
      const end = db.prepare('UPDATE grants SET ended=1, reason=? WHERE connection=? AND agent=?')
      for (const { agent, reason } of affected) end.run(reason, connection, agent)
    },
  }
}

// A single snapshot includes both stop signals. Resume cannot admit a call ahead of the sweep.
export function permission(db: DatabaseSync, connection: string, agent: string, now: number, acted: number) {
  return transaction(db, () => checkPermission(db, connection, agent, now, acted))
}

function checkPermission(db: DatabaseSync, connection: string, agent: string, now: number, acted: number) {
  const row = db.prepare(`SELECT g.*,c.ceiling,c.activated,c.revoked,
    EXISTS(SELECT 1 FROM flags WHERE name='stop') AS stopped,
    (SELECT value FROM numbers WHERE name='stop') AS count
    FROM grants g JOIN connections c ON c.id=g.connection WHERE g.connection=? AND g.agent=?`)
    .get(connection, agent) as (Row & { stopped: number, count: number }) | undefined
  if (!row || !row.activated || row.revoked || row.ended || row.journal < 0) return
  const ceiling: Ceiling = JSON.parse(row.ceiling)
  const { root, dev, ino, commands } = row
  const write = !!row.write
  const programs: string[] = JSON.parse(row.programs)
  const reason = expired(db, row, now) ? 'expired' :
    !verified(db, row, programs, ceiling) ? 'unverified named program' :
    !allowed(ceiling, { root, write, commands, programs }) ? 'outside ceiling' :
    protectedRoot(db, root) ? 'protected or unavailable folder' : undefined
  if (reason) {
    db.prepare('UPDATE grants SET ended=1, reason=? WHERE connection=? AND agent=?')
      .run(reason, connection, agent)
    return
  }
  if (row.stopped || row.count !== acted) return
  return { connection, agent, root, journalExpected: !!row.journal, rootId: { dev, ino }, write, commands,
    programs: programs.map(name => ceiling.programs.find(p => p.name === name)!) }
}

export type Grant = NonNullable<ReturnType<typeof permission>>

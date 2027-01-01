import type { BigIntStats } from 'node:fs'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { config, hash, home, transactionAt, type Clock } from './state.ts'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Ceiling } from './state.ts'
import { isCatalogProgram } from './worker/catalog-program.ts'
import { readPolicy, type StoredPolicy } from './core/policy-store.ts'
import { editionKey, lastingKey, untilRevoked } from './core/grant-life.ts'
import { check, OwnerError, ownerCode } from './core/owner-error.ts'

// The grants table checks the same. An id of letters and digits alone is also a valid madang label.
export const agentPattern = /^[a-z0-9-]{1,40}$/
// The exact form randomUUID() issues. Commands for one participant never accept a label.
export const connectionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function absolute(path: string) {
  check(isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]|^\\\\/i.test(path)),
    'An absolute path is required', 'folder_refused')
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

// A literal local drive root such as D:\, in the form realpath gives it. Not a share, a device path or a
// folder mount. The worker still requires a local NTFS volume before it serves the folder.
export function isDriveRoot(path: string) {
  return /^[A-Za-z]:\\$/.test(path)
}

// A protected folder strictly below a drive root. The worker refuses it and everything below it by
// canonical path and, while it exists, by volume and file id. dev and ino are null for a missing folder.
export type Exclusion = { path: string, dev: string | null, ino: string | null }

// For folders that do not exist yet, compared by name without case.
function lexicallyWithin(root: string, path: string) {
  const a = root.toUpperCase(), b = path.toUpperCase()
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

export function checkedPath(db: GrantQueries, value: string, kind: 'folder' | 'program',
                            installation = resolve(import.meta.dirname, '..')) {
  return inspectPath(db, value, kind, installation).path
}

// A drive root may hold protected folders and named program folders; they become exclusions instead of
// refusals. Any other overlap is still refused, as is a protected folder that is or holds the drive root.
// driveRoot exists for tests with synthetic folders. Everything else uses isDriveRoot.
export function inspectPath(db: GrantQueries, value: string, kind: 'folder' | 'program',
                            installation = resolve(import.meta.dirname, '..'), driveRoot = isDriveRoot) {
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
  function below(root: string, entry: string) {
    if (!driveRoot(root) || !contains(root, entry, identity)) return false
    const a = identity(root), b = identity(entry)
    return a.dev !== b.dev || a.ino !== b.ino
  }
  const path = canonical(value)
  const stat = identity(path)
  const exclusions = new Map<string, Exclusion>()
  function exclude(entry: string, exists = true) {
    const id = exists ? identity(entry) : undefined
    exclusions.set(entry.toUpperCase(), { path: entry, dev: id ? String(id.dev) : null, ino: id ? String(id.ino) : null })
  }
  if (kind === 'folder') {
    check(stat.isDirectory(), 'Expected an existing folder', 'folder_refused')
    const { shells, protectedFolders } = config(undefined, false)
    const folders = [home(), installation, dirname(process.execPath), ...protectedFolders]
    for (const shell of Object.values(shells)) if (shell) folders.push(dirname(shell))
    for (const entry of folders) {
      let inside, overlapping
      try {
        const folder = canonical(entry)
        inside = below(path, folder)
        if (inside) exclude(folder)
        else overlapping = overlap(folder, path)
      } catch {
        throw new OwnerError(`Protected folder ${entry} cannot be found, so no work folder can be checked against it. ` +
          'Put it back, or correct protectedFolders and shells in config.json.', 'folder_unknown')
      }
      check(!overlapping, 'Overlap with a protected folder', 'folder_refused')
    }
  } else check(stat.isFile(), 'Expected an existing program file')
  for (const row of db.prepare('SELECT label,ceiling FROM connections WHERE NOT revoked').iterate()) {
    const ceiling: Ceiling = GrantListing.decode(db, String(row.ceiling))
    if (kind === 'folder') {
      for (const program of ceiling.programs) {
        let folder
        try { folder = canonical(dirname(program.path)) } catch {
          // A missing program folder could be created through the grant later. Keep it out by name.
          const missing = resolve(dirname(program.path))
          if (!lexicallyWithin(path, missing)) continue
          check(driveRoot(path) && missing.toUpperCase() !== path.toUpperCase(),
            'Overlap with a named program folder', 'folder_refused')
          exclude(missing, false)
          continue
        }
        if (below(path, folder)) exclude(folder)
        else check(!overlap(path, folder), 'Overlap with a named program folder', 'folder_refused')
      }
    } else {
      for (const folder of ceiling.folders) {
        let root
        try { root = canonical(folder.path) } catch {
          // A missing work folder can come back. Compare it by name, like a missing program folder.
          check(!lexicallyWithin(dirname(path), folder.path) && !lexicallyWithin(folder.path, dirname(path)),
            `Program overlaps ${folder.path}, a missing work folder of connection ${row.label}`)
          continue
        }
        if (!below(root, dirname(path))) check(!overlap(root, dirname(path)), 'Program overlaps a ceiling folder')
      }
    }
  }
  if (kind === 'program') {
    // Below a drive-root ceiling, an ordinary granted folder must not hold the program folder either.
    for (const row of db.prepare(`SELECT g.root FROM grants g JOIN connections c ON c.id=g.connection
        WHERE NOT c.revoked AND (NOT g.ended OR g.reason='expired')`).iterate()) {
      let root
      try { root = canonical(String(row.root)) } catch { continue }
      if (!below(root, dirname(path))) check(!overlap(root, dirname(path)), 'Program overlaps a ceiling folder')
    }
  }
  return { path, exclusions: [...exclusions.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) }
}

// A named program of this kind runs whatever its arguments say, so it needs fixed ones.
const interpreter = /^(node(js)?|pythonw?[\d.]*|pyw?|powershell(_ise)?|pwsh|cmd|command|(?:ba|da|z|k|c|tc|fi|a|mk)?sh|[cw]script|mshta|perl|ruby|php|lua|deno|bun|javaw?)$/i
export function isInterpreter(path: string) {
  return interpreter.test(basename(path).trimEnd().replace(/[. ]+$/, '').replace(/\.(exe|com|bat|cmd)$/i, ''))
}

export function ceilingFolder(db: DatabaseSync, value: string, installation: string) {
  const path = checkedPath(db, value, 'folder', installation)
  const { dev, ino } = statSync(path, { bigint: true })
  return { path, dev: String(dev), ino: String(ino) }
}

// The exclusions of a root that still passes, or undefined when it became protected or unavailable. Null while nobody
// can tell, because the settings or a protected folder cannot be read now.
function rootExclusions(db: DatabaseSync, root: string) {
  try {
    const { path, exclusions } = inspectPath(db, root, 'folder')
    return path === root ? exclusions : undefined
  } catch (error) {
    return ['folder_unknown', 'config_invalid', 'config_locked'].includes(ownerCode(error) ?? '') ? null : undefined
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
  if (row.expires === untilRevoked)
    return !db.prepare('SELECT 1 FROM flags WHERE name=?').get(lastingKey(row.connection,row.agent))
  const key = row.connection + '/' + row.agent
  const { wall, previous, deadline } = db.prepare(`SELECT
    (SELECT value FROM numbers WHERE name=?) AS wall,
    (SELECT value FROM numbers WHERE name=?) AS previous,
    (SELECT value FROM numbers WHERE name=?) AS deadline`).get('wall:' + key, 'tick:' + key, 'deadline:' + key) as
    { wall: number | null, previous: number | null, deadline: number | null }
  const tick = ticks()
  if (wall === null || previous === null || deadline === null ||
      now < wall || tick < previous || tick >= deadline) return true
  if (advanceClock && now !== wall) recordClock(db, row.connection, row.agent, now, row.expires, tick, deadline)
  return false
}

// Only a clock expiry is reversible. Never adopt a replacement folder or a new journal.
export function grantEdition(db:GrantQueries, connection:string, agent:string) {
  return Number(db.prepare('SELECT value FROM numbers WHERE name=?').get(editionKey(connection,agent))?.value ?? 0)
}

export function journalFolder(dir:string, edition:number) {
  return edition ? join(dir,'scope-'+edition) : dir
}

export function renewalBlock(db: GrantQueries, row: Row, installation: string) {
  if (row.revoked) return 'connection revoked'
  if (!row.activated) return 'connection inactive'
  if (row.ended && row.reason !== 'expired') return row.reason ?? 'grant ended'
  if (row.journal < 0 || (row.journal && !existsSync(join(journalFolder(join(home(), 'agents', row.connection, row.agent),
      grantEdition(db,row.connection,row.agent)), 'journal.db')))) {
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

// What rootExclusions says of a pinned folder, or undefined when it is gone or another one has its name.
function pinnedExclusions(db:DatabaseSync, {path,dev,ino}:StoredPolicy['projects'][number]) {
  const stat=statSync(path,{bigint:true,throwIfNoEntry:false})
  return stat && String(stat.dev)===dev && String(stat.ino)===ino ? rootExclusions(db,path) : undefined
}

// The work folders that keep policyRoots from answering, for the owner's page. Not those nobody can judge now.
export function unusableProjects(db:DatabaseSync, id:string) {
  return (readPolicy(db,id)?.projects ?? []).filter(folder=>{
    try { return pinnedExclusions(db,folder)===undefined } catch { return true }
  }).map(({path})=>path)
}

// The policy worker is independent of grants. Validate pinned projects every time,
// including immediately before publication and before releasing a result.
export function policyRoots(db:DatabaseSync, policy:StoredPolicy) {
  const roots = []
  const seen = new Set<string>()
  for (const folder of [...policy.projects,...policy.drives]) {
    if (seen.has(folder.path)) continue
    seen.add(folder.path)
    const {path,dev,ino}=folder
    const exclusions=pinnedExclusions(db,folder)
    if (!exclusions) {
      if (policy.projects.includes(folder)) return
      continue // A removed or replaced volume never inherits the prior grant.
    }
    roots.push({root:path,rootId:{dev,ino},exclusions})
  }
  return roots
}

// A single snapshot includes both stop signals. Resume cannot admit a call ahead of the sweep.
// The time is read under the write lock (see transactionAt).
export function permission(db: DatabaseSync, connection: string, agent: string, clock: Clock, acted: number) {
  return transactionAt(db, clock, now => checkPermission(db, connection, agent, now, acted))
}

export function checkPermission(db: DatabaseSync, connection: string, agent: string, now: number, acted: number, readOnly = false, inspectWhilePaused = false) {
  const policy=readPolicy(db,connection)
  if (policy) {
    if (policy.agent!==agent || policy.journal<0 ||
        !db.prepare("SELECT 1 FROM connections WHERE id=? AND activated AND NOT revoked AND " +
          "NOT EXISTS(SELECT 1 FROM flags WHERE name='stop') AND (SELECT value FROM numbers WHERE name='stop')=?")
          .get(connection,acted)) return
    const roots=policyRoots(db,policy)
    if (!roots?.length) return
    // Only unrestricted full access skips per-operation approval, including in scripts.
    return {connection,agent,edition:policy.edition,policyEpoch:policy.epoch,journalExpected:!!policy.journal,
      ...roots[0]!,policyRoots:roots,write:true,commands:'all' as const,programs:[],
      guidanceRoots:policy.sandbox==='danger-full-access' && policy.approval!=='always'
        ? roots.map(r=>r.root) : policy.projects.map(p=>p.path),
      policyAutomatic:policy.sandbox==='danger-full-access' && policy.approval!=='always'}
  }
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
  let exclusions: Exclusion[] | null | undefined
  const reason = expired(db, row, now, !readOnly) ? 'expired' :
    !verified(db, row, programs, ceiling) ? 'unverified named program' :
    !allowed(ceiling, { root, write, commands, programs }) ? 'outside ceiling' :
    (exclusions = rootExclusions(db, root)) === undefined ? 'protected or unavailable folder' : undefined
  if (reason) {
    if (readOnly) return
    db.prepare('UPDATE grants SET ended=1, reason=? WHERE connection=? AND agent=?')
      .run(reason, connection, agent)
    return
  }
  if (!exclusions) return // Refused as long as nobody can tell. The grant stays for when the folder is back.
  if ((!inspectWhilePaused && row.stopped) || row.count !== acted) return
  // A rapid enable/disable of policy mode must still retire an in-flight manual worker.
  const resume=db.prepare('SELECT value FROM numbers WHERE name=?').get('resume:'+connection)?.value
  return { connection, agent, root, policyEpoch:undefined, resume, edition:grantEdition(db,connection,agent),
    journalExpected: !!row.journal, rootId: { dev, ino }, write, commands,
    programs: programs.map(name => ceiling.programs.find(p => p.name === name)!), exclusions }
}

export type Grant = NonNullable<ReturnType<typeof permission>>

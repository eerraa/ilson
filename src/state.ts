import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homePath, replaceHomeFile } from './home.ts'
import { join } from 'node:path'
import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite'
import { check, OwnerError, ownerCode, StartupError } from './core/owner-error.ts'
import { isHostVerifier } from './core/grant-life.ts'
import { hasTunnel, isTunnel } from './core/tunnel.ts'
import { hasTable } from './core/schema.ts'
import { workHooks } from './core/work.ts'
import { hasRouter, running } from './marks.ts'
import { z } from 'zod'
import { answerBytes, callCeilingSeconds, jobOutputs, maxWaitSeconds, scriptLimits } from './worker/protocol.ts'

export { hasTable, homePath }

export function home() {
  const dir = homePath()
  // Not allowed, on a drive that is gone, or a file has its name.
  try { mkdirSync(dir, { recursive: true }) } catch { throw new StartupError('data_folder_denied', dir) }
  return dir
}

function installed(...paths: string[]) {
  return paths.find(path => /^[a-z]:[\\/]/i.test(path) && existsSync(path)) ?? null
}

// The standard form of an HTTPS origin, however it was written (HTTPS://PC.example.org:443/).
export function httpsOrigin(value: string) {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && url.href === url.origin + '/' ? url.origin : undefined
}

const shell = z.string().regex(/^[a-z]:[\\/]/i).nullable()
const positive = z.int().positive()
const configSchema = z.object({
  publicUrl: z.string().refine(value => httpsOrigin(value) === value, 'Expected an HTTPS origin without a trailing slash').optional(),
  port: z.int().min(1).max(65535).default(24026),
  shells: z.object({
    powershell: shell.default(() => installed(
      join(process.env.ProgramFiles ?? '', 'PowerShell/7/pwsh.exe'),
      join(process.env.SystemRoot ?? '', 'System32/WindowsPowerShell/v1.0/powershell.exe'))),
    bash: shell.default(() => installed(join(process.env.ProgramFiles ?? '', 'Git/bin/bash.exe'))),
  }).prefault({}),
  // A router started from an agent session carries that session's identity. A command must not inherit it.
  stripEnv: z.array(z.string().min(1)).default(
    ['T3CODE_THREAD_ID', 'PASEO_AGENT_ID', 'CODEX_THREAD_ID', 'MADANG_AGENT', 'MADANG_KEY_FILE']),
  limits: z.object({
    ...scriptLimits,
    scriptSeconds: positive.max(callCeilingSeconds).default(100),
    maxScriptSeconds: positive.max(callCeilingSeconds).default(callCeilingSeconds),
    maxWaitSeconds,
    scriptsOnPC: positive.default(24),
    callSeconds: positive.max(2147481).default(30),
    // Every worker of a cloud connection works through the same agent, so callsPerAgent, callsPerConnection, commands and
    // outputBytes hold for all of them together. They guard the PC against a flood: 24 workers at work stay below them.
    callsPerAgent: positive.default(64),
    callsPerConnection: positive.default(64),
    callsOnPC: positive.default(128),
    workersOnPC: positive.default(24),
    commands: z.int().nonnegative().default(24),
    answerBytes: answerBytes.default(49152),
    logBytes: positive.min(4096).default(4 * 1024 * 1024),
    jobOutputs,
    outputBytes: z.int().nonnegative().default(512 * 1024 * 1024),
    jobOutputBytes: z.int().nonnegative().default(16 * 1024 * 1024),
  }).prefault({}),
  protectedFolders: z.array(z.string().min(1)).default([]),
  redirectHosts: z.array(z.string().min(1)).default(['chatgpt.com', 'claude.ai']),
})

// Clients sign in with the address, so it stays while any connection does, except through a move (address-move.ts).
// Without a connection, a mistyped address can be corrected.
// The local verifier's connection never signs in and is in no list, and one through a tunnel needs no address: neither counts.
export const pinned = (db: DatabaseSync) => db.prepare('SELECT origin FROM issuer WHERE id=1').get()?.origin as string | undefined
export const openMove = (db: DatabaseSync) => !hasTable(db, 'address_move') ? undefined :
  db.prepare('SELECT previous,next FROM address_move').get() as { previous: string, next: string } | undefined
export function otherIssuer(db: DatabaseSync, address?: string) {
  const pin = pinned(db)
  return !!pin && pin !== address && (!!openMove(db) || !!db.prepare('SELECT 1 FROM connections WHERE NOT revoked AND NOT ' + isHostVerifier('connections.id') + ' AND NOT ' + isTunnel + ' LIMIT 1').get())
}

// Setting an address must not replace a working one with an origin that this home cannot start.
function checkSavedIssuer(db: DatabaseSync, address: string, previous: unknown) {
  if (!hasTable(db, 'issuer')) return
  if (otherIssuer(db, address)) throw new OwnerError('Connections still use another address. No change was saved. ' +
    'To move them, change the public address in Manager > Settings.', 'issuer_mismatch')
  // A server reads its address once, at the start. A connection made after a change would belong to the old one.
  if (address !== previous && address !== pinned(db) && running(homePath()))
    throw new OwnerError('Shut down the server before you change its address. No change was saved.', 'server_running')
}

// Says nothing about the contents: another program holds the file, or its permissions are in the way.
const locked = (error: unknown) => /^E(ACCES|BUSY|PERM)$/.test(String((error as NodeJS.ErrnoException).code))

// The text of config.json, or undefined without one.
export function configText(path: string) {
  try { return readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new StartupError(locked(error) ? 'config_locked' : 'config_invalid')
  }
}
// Some Windows programs save it with a byte order mark.
export const configValues = (text = '{}') => JSON.parse(text.replace(/^\uFEFF/, ''))

// Without a text the file goes. False: something else changed it after `original` was read, and that stays.
function replaceConfig(path: string, original: string | undefined, text: string | undefined) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    if (text !== undefined) try { writeFileSync(temp, text, { flag:'wx', mode:0o600 }) }
      catch (error) { throw locked(error) ? new StartupError('data_folder_denied', homePath()) : error }
    if (configText(path) !== original) return false
    if (text === undefined) rmSync(path)
    else replaceHomeFile(temp, path)
    return true
  } catch (error) { throw locked(error) ? new StartupError('config_locked') : error } finally { rmSync(temp, { force:true }) }
}

// The one way to save config.json. Inside a transaction of `db` it goes back when that one fails after all.
export function saveConfig(path: string, original: string | undefined, values: object, db?: DatabaseSync) {
  const text = JSON.stringify(values, null, 2) + '\n'
  if (!replaceConfig(path, original, text)) return false
  if (db) undo.set(db, () => { replaceConfig(path, text, original) })
  return true
}

export function config(publicUrl?: string, persist = true) {
  const path = join(persist ? home() : homePath(), 'config.json')
  const address = publicUrl === undefined ? undefined : httpsOrigin(publicUrl)
  if (publicUrl !== undefined && !address) throw new StartupError('public_url_invalid')
  const run = (db?: DatabaseSync) => {
    const original = configText(path)
    let settings
    try { settings = configValues(original) } catch { throw new StartupError('config_invalid') }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new StartupError('config_invalid')
    const previous = settings.publicUrl
    if (address) settings = { ...settings, publicUrl:address }
    const parsed = configSchema.safeParse(settings)
    if (!parsed.success) throw new StartupError('config_invalid', [...new Set(parsed.error.issues.map(i => i.path.join('.')))].filter(Boolean).join(', '))
    if (address && db) checkSavedIssuer(db, address, previous)
    if (persist && (address || original === undefined)) {
      // Keys this version does not know stay in the file.
      const saved = saveConfig(path, original, { ...parsed.data, ...settings }, db)
      check(saved || !address, 'Another program changed config.json meanwhile. No change was saved. Try again.')
    }
    return parsed.data
  }
  // Under the same lock as the manager's changes. Setting up a new address does not initialize the database.
  if (!address || !existsSync(join(homePath(), 'state.db'))) return run()
  const db = openState({ timeout:5000 })
  try { return transaction(db, () => run(db)) } catch (error) { throw explained(db, error) } finally { db.close() }
}

// Read only: status and an explicit background start must agree about this home's setup.
export function startupReadiness(db: DatabaseSync): { state:'ready' | 'missing', port:number } | { state:'invalid' | 'locked' | 'mismatch' } {
  try {
    const { publicUrl, port } = config(undefined, false)
    if (otherIssuer(db, publicUrl)) return { state:'mismatch' }
    return { state:publicUrl || hasTunnel(db) ? 'ready' : 'missing', port }
  } catch (error) { return { state:ownerCode(error) === 'config_locked' ? 'locked' : 'invalid' } }
}

export type Ceiling = {
  folders: { path: string, dev: string, ino: string }[]
  write: boolean
  commands: 'none' | 'named' | 'all'
  programs: { name: string, path: string, args: string[], env?: Record<string, string> }[]
}
export type Connection = { id: string, label: string, ceiling: Ceiling }
export type ConnectionRow = Omit<Connection, 'ceiling'> & { ceiling: string }
export const random = () => randomBytes(32).toString('base64url')
export const hash = (value: string) => createHash('sha256').update(value).digest('base64url')

// The number on the sign-in page, such as "123 456". The owner compares it by eye with the one on this PC,
// which rebuilds it without the browser's secret. It never selects a request: requestId() does.
export function displayNumber(attemptHash: string) {
  const value = createHash('sha256').update('display:' + attemptHash).digest().readUIntBE(0, 6) % 1_000_000
  return String(value).padStart(6, '0').replace(/^.../, '$& ')
}
export const requestId = (attemptHash: string) => createHash('sha256').update('request:' + attemptHash).digest('hex')

// SQLite may not change the file (8), or cannot open it or make its own beside it (14). It calls a file broken (11) or no
// database at all (26), as after a power cut. That can also be a task record, so say it of this database only if it fails
// its own check.
export function explained(db: DatabaseSync | undefined, error: unknown) {
  const code = Number((error as { errcode?: unknown } | null)?.errcode) & 255
  if (code === 8 || code === 14) return new StartupError('data_folder_denied', homePath())
  if (!db || ![11, 26].includes(code)) return error
  try { if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok') return error } catch { /* It does fail. */ }
  return new StartupError('database_unreadable')
}

export function openState(options: DatabaseSyncOptions) {
  try { return new DatabaseSync(join(homePath(), 'state.db'), options) } catch (error) { throw explained(undefined, error) }
}

export function openDatabase() {
  home()
  const db = openState({ timeout: 5000 })
  try {
    // Two first opens can meet while the file changes to WAL. SQLite refuses that without waiting.
    for (let tries = 0; ; tries++) {
      try {
        db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
        break
      } catch (error) {
        if (tries === 50 || !String(error).includes('locked')) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
      }
    }
    transaction(db, () => {
      const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
      if (version === 5) return
      if (version !== 0 || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        throw new StartupError('database_incompatible')
      }
      db.exec(`
        CREATE TABLE clients (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL,
          method TEXT NOT NULL, secret_hash TEXT
        );
        CREATE TABLE connections (
          id TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES clients,
          label TEXT NOT NULL, ceiling TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
          activated INTEGER NOT NULL DEFAULT 0,
          memo TEXT, -- what the owner notes about it, such as its account; only the manager on this PC shows it
          held_client TEXT, -- while a move to another address is open: the client of the sign-ins set aside (address-move.ts)
          tunnel_key TEXT -- OpenAI's runtime key of a connection through a tunnel, encrypted by Windows (tunnel.ts)
        );
        CREATE TABLE attempts (
          attempt_hash TEXT PRIMARY KEY, display_hash TEXT NOT NULL UNIQUE,
          client TEXT NOT NULL REFERENCES clients ON DELETE CASCADE, redirect TEXT NOT NULL,
          state TEXT, challenge TEXT NOT NULL, remote TEXT NOT NULL, created INTEGER NOT NULL,
          expires INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
          connection TEXT REFERENCES connections, code_hash TEXT UNIQUE
        );
        CREATE TABLE tokens (
          token_hash TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES connections,
          kind TEXT NOT NULL, expires INTEGER NOT NULL
        );
        CREATE INDEX expiry ON tokens(expires);
        CREATE INDEX owner ON tokens(connection);
        CREATE TABLE flags (name TEXT PRIMARY KEY);
        CREATE TABLE numbers (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
        CREATE TABLE issuer (id INTEGER PRIMARY KEY CHECK(id=1), origin TEXT NOT NULL);
        CREATE INDEX client_connections ON connections(client);
        CREATE INDEX activation_attempts ON attempts(connection);
        CREATE TABLE grants (
          connection TEXT NOT NULL REFERENCES connections, agent TEXT NOT NULL
            CHECK(length(agent) BETWEEN 1 AND 40 AND agent NOT GLOB '*[^a-z0-9-]*'),
          root TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, write INTEGER NOT NULL,
          commands TEXT NOT NULL CHECK(commands IN ('none','named','all')), programs TEXT NOT NULL,
          created INTEGER NOT NULL, expires INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0, reason TEXT,
          journal INTEGER NOT NULL DEFAULT 0 CHECK(journal IN (-1,0,1)), PRIMARY KEY(connection,agent)
        ) STRICT;
        CREATE TRIGGER revoke_grants AFTER UPDATE OF revoked ON connections WHEN NEW.revoked
        BEGIN
          UPDATE grants SET ended=1, reason='connection revoked' WHERE connection=NEW.id AND NOT ended;
        END;
        INSERT INTO numbers VALUES ('stop',0);
        CREATE TABLE router (
          id INTEGER PRIMARY KEY CHECK(id=1), boot TEXT NOT NULL, pid INTEGER NOT NULL,
          started INTEGER NOT NULL, heartbeat INTEGER NOT NULL, completed INTEGER NOT NULL,
          workers INTEGER NOT NULL, ended INTEGER NOT NULL,
          seen INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        PRAGMA user_version=5;
      `)
    })
    return db
  } catch (error) {
    const known = explained(db, error)
    db.close()
    throw known
  }
}

export function pinIssuer(db: DatabaseSync, origin: string) {
  transaction(db, () => {
    if (otherIssuer(db, origin)) throw new StartupError('issuer_mismatch')
    db.prepare('INSERT OR REPLACE INTO issuer VALUES (1, ?)').run(origin)
  })
}

export function sweep(db: DatabaseSync, now: number): void {
  if (!db.isTransaction) return transaction(db, () => sweep(db, now))
  db.prepare(`UPDATE connections SET revoked=1 WHERE NOT activated AND NOT revoked
    AND NOT EXISTS (SELECT 1 FROM attempts WHERE connection=connections.id AND expires>?)`).run(now)
  if (!hasTable(db, 'policy_approvals')) return
  if (hasTable(db, 'managed_bindings')) {
    db.exec('SAVEPOINT expiry_events')
    try {
      workHooks().expireApprovals(db, now)
      db.exec('RELEASE expiry_events')
    } catch {
      // Defer cleanup, never the expiry or a connection revocation.
      db.exec('ROLLBACK TO expiry_events; RELEASE expiry_events')
      return
    }
  }
  db.prepare("DELETE FROM policy_approvals WHERE expires<=?").run(now)
}

export function enrollment(db: DatabaseSync, until?: number) {
  db.exec("UPDATE attempts SET status='denied' WHERE status='pending'")
  if (until === undefined) db.exec("DELETE FROM numbers WHERE name='enroll_until'")
  else {
    db.prepare("INSERT OR REPLACE INTO numbers VALUES ('enroll_until', ?)").run(until)
    db.exec("DELETE FROM numbers WHERE name='refused_at'")
  }
}

// A client that came while the window was closed. It shows its user an error of its own, so the Overview says why.
// Anyone can send such a request, so it is kept at most once a minute.
export function noteRefused(db: DatabaseSync, now: number) {
  if (now - (refusedAt(db) ?? 0) >= 60_000) db.prepare("INSERT OR REPLACE INTO numbers VALUES ('refused_at', ?)").run(now)
}
export function refusedAt(db: DatabaseSync) {
  const row = db.prepare("SELECT value FROM numbers WHERE name='refused_at'").get()
  return row ? Number(row.value) : undefined
}

// Registration and approval answer only while the owner holds this window open.
export function enrolling(db: DatabaseSync, now: number) {
  const row = db.prepare("SELECT value FROM numbers WHERE name='enroll_until'").get()
  return !!row && Number(row.value) > now
}

// What an open transaction changed outside its database.
const undo = new WeakMap<DatabaseSync, () => void>()
export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // Where it cannot be put back either, the two differ, and a server does not start on that.
    try { undo.get(db)?.() } catch { /* The first error tells more. */ }
    // A full disk can have ended it already.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally { undo.delete(db) }
}

// The time of one database operation: a clock function, or a fixed time a caller supplies.
export type Clock = number | (() => number)
export const timeOf = (clock: Clock) => typeof clock === 'number' ? clock : clock()

// Another process may record a later grant clock (wall) while this one waits for the
// write lock. A time read before the lock can then be older than that record and would
// look like a clock rollback. Read the time only once the lock is held, and use that
// one value for the whole operation. Inside an open transaction the lock is already held.
export function transactionAt<T>(db: DatabaseSync, clock: Clock, action: (now: number) => T): T {
  if (db.isTransaction) return action(timeOf(clock))
  return transaction(db, () => action(timeOf(clock)))
}

// The same for reads: start the read snapshot first, then read the time. Every clock
// record in the snapshot was then written before that time. The action must not write,
// wait for input, start a process or do other external I/O.
export function snapshotAt<T>(db: DatabaseSync, clock: Clock, action: (now: number) => T): T {
  if (db.isTransaction) return action(timeOf(clock))
  db.exec('BEGIN')
  try {
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
    const result = action(timeOf(clock))
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function stopped(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM flags WHERE name='stop'").get()
}

export function stopCount(db: DatabaseSync) {
  return Number(db.prepare("SELECT value FROM numbers WHERE name='stop'").get()!.value)
}

// A shutdown ends this run, including a supervisor waiting between boots. A new run
// takes the new value as its baseline. The persistent admission stop is independent.
export function shutdownCount(db: DatabaseSync) {
  return Number(db.prepare("SELECT value FROM numbers WHERE name='shutdown'").get()?.value ?? 0)
}

export function routerStatus(db: DatabaseSync, now: number) {
  const row = db.prepare('SELECT boot,pid,started,heartbeat,seen,completed,workers,ended,confirmed FROM router').get() as
    { boot: string, pid: number, started: number, heartbeat: number, seen: number, completed: number,
      workers: number, ended: number, confirmed: number } | undefined
  if (!row) return null
  let live = row.heartbeat > 0 && row.heartbeat > now - 3000 && row.pid > 0
  if (live) {
    try {
      process.kill(row.pid, 0)
      live = hasRouter(home(), row.boot)
    } catch { live = false }
  }
  return { ...row, live }
}

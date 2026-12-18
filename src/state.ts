import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homePath } from './home.ts'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hasRouter } from './marks.ts'
import { z } from 'zod'
import { answerBytes, callCeilingSeconds, jobOutputs, maxWaitSeconds, scriptLimits } from './worker/protocol.ts'

export { homePath }

export function home() {
  const dir = homePath()
  mkdirSync(dir, { recursive: true })
  return dir
}

function installed(...paths: string[]) {
  return paths.find(path => /^[a-z]:[\\/]/i.test(path) && existsSync(path)) ?? null
}

const shell = z.string().regex(/^[a-z]:[\\/]/i).nullable()
const positive = z.int().positive()
const configSchema = z.object({
  publicUrl: z.string().refine(value => {
    const url = URL.parse(value)
    return url?.protocol === 'https:' && url.origin === value
  }, 'Expected an HTTPS origin without a trailing slash').optional(),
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
    scriptsOnPC: positive.default(4),
    callSeconds: positive.max(2147481).default(30),
    callsPerAgent: positive.default(4),
    callsPerConnection: positive.default(16),
    callsOnPC: positive.default(32),
    workersOnPC: positive.default(24),
    commands: z.int().nonnegative().default(2),
    answerBytes: answerBytes.default(49152),
    logBytes: positive.min(4096).default(4 * 1024 * 1024),
    jobOutputs,
    maxRunSeconds: positive.max(2147483).default(600),
    outputBytes: z.int().nonnegative().default(256 * 1024 * 1024),
    jobOutputBytes: z.int().nonnegative().default(16 * 1024 * 1024),
  }).prefault({}),
  protectedFolders: z.array(z.string().min(1)).default([]),
  redirectHosts: z.array(z.string().min(1)).default(['chatgpt.com', 'claude.ai']),
})

export function config(publicUrl?: string, persist = true) {
  const path = join(persist ? home() : homePath(), 'config.json')
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  if (publicUrl !== undefined) settings.publicUrl = publicUrl.replace(/\/$/, '')
  const result = configSchema.parse(settings)
  if (persist && (publicUrl !== undefined || !existsSync(path))) {
    writeFileSync(path, JSON.stringify(result, null, 2) + '\n')
  }
  return result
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

// The CLI can reconstruct the display code without having the browser's secret.
export function displayCode(attemptHash: string) {
  const bytes = createHash('sha256').update('display:' + attemptHash).digest()
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const code = Array.from(bytes.subarray(0, 8), b => alphabet[b % 32]).join('')
  return code.slice(0, 4) + '-' + code.slice(4)
}

export function openDatabase() {
  const file = join(home(), 'state.db')
  const db = new DatabaseSync(file, { timeout: 5000 })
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
        throw new Error('Unsupported database ' + file + '. Move it aside and enroll again.')
      }
      db.exec(`
        CREATE TABLE clients (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL,
          method TEXT NOT NULL, secret_hash TEXT
        );
        CREATE TABLE connections (
          id TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES clients,
          label TEXT NOT NULL, ceiling TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
          activated INTEGER NOT NULL DEFAULT 0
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
    db.close()
    throw error
  }
}

export function pinIssuer(db: DatabaseSync, origin: string) {
  transaction(db, () => {
    db.prepare('INSERT OR IGNORE INTO issuer VALUES (1, ?)').run(origin)
    if (db.prepare('SELECT origin FROM issuer').get()?.origin !== origin) {
      throw new Error('This database is pinned to a different issuer')
    }
  })
}

export function sweep(db: DatabaseSync, now: number) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='policy_approvals'").get())
    db.prepare("DELETE FROM policy_approvals WHERE expires<=?").run(now)
  db.prepare(`UPDATE connections SET revoked=1 WHERE NOT activated AND NOT revoked
    AND NOT EXISTS (SELECT 1 FROM attempts WHERE connection=connections.id AND expires>?)`).run(now)
}

export function enrollment(db: DatabaseSync, until?: number) {
  db.exec("UPDATE attempts SET status='denied' WHERE status='pending'")
  if (until === undefined) db.exec("DELETE FROM numbers WHERE name='enroll_until'")
  else db.prepare("INSERT OR REPLACE INTO numbers VALUES ('enroll_until', ?)").run(until)
}

// Registration and approval answer only while the owner holds this window open.
export function enrolling(db: DatabaseSync, now: number) {
  const row = db.prepare("SELECT value FROM numbers WHERE name='enroll_until'").get()
  return !!row && Number(row.value) > now
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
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

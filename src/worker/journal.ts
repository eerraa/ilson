import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fail, fatal, size } from './protocol.ts'
import type { Tracked } from './inputs.ts'
import type { Config, Result } from './protocol.ts'

export type Row = {
  op: string, fingerprint: string, incarnation: string, job: string | null,
  outcome: string | null, tracked?: string | null, produced?: string | null, shell: string | null, shellVersion: string | null
}

export type StatusRow = Pick<Row, 'op' | 'incarnation' | 'job' | 'shell' | 'shellVersion' | 'outcome'>

type PassingCheck = Readonly<{ op: string, job: string, tracked: string, produced: string | null }>

export class Journal {
  db: DatabaseSync
  incarnation: string
  private passing?: { revision: number, rows: readonly PassingCheck[] }

  constructor(config: Config) {
    this.incarnation = config.incarnation
    const file = join(config.stateDir, 'journal.db')
    if (config.journalExpected && !existsSync(file)) throw new Error('Unexpected journal state')
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA synchronous=FULL')
    const check = this.db.prepare('PRAGMA quick_check').get()
    if (check?.quick_check !== 'ok') throw new Error('Journal corrupt')
    // A truncated existing journal must not be mistaken for a new grant.
    if (!config.journalExpected) this.db.exec('CREATE TABLE IF NOT EXISTS operations (' +
      'op TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, incarnation TEXT NOT NULL, job TEXT UNIQUE, ' +
      'shell TEXT, shellVersion TEXT, outcome TEXT CHECK (json_valid(outcome))) STRICT')
    const row = this.db.prepare('SELECT op,fingerprint,incarnation,job,shell,shellVersion,outcome FROM operations LIMIT 1').get()
    if (row && !config.journalExpected) throw new Error('Unexpected journal history')
    // Additive, restartable migration. Older workers replay outcome verbatim:
    // keep private file metadata out of that JSON, even on downgrade.
    const columns = this.db.prepare('PRAGMA table_info(operations)').all()
    for (const name of ['file_path', 'tracked', 'produced']) {
      if (!columns.some(column => column.name === name)) this.db.exec('ALTER TABLE operations ADD COLUMN ' + name + ' TEXT')
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS build_history ON operations((produced IS NOT NULL)) WHERE (produced IS NOT NULL)=1;
      CREATE INDEX IF NOT EXISTS unfinished ON operations(incarnation) WHERE outcome IS NULL;
      CREATE TABLE IF NOT EXISTS script_store (
        scope TEXT PRIMARY KEY, worker TEXT NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
        empty INTEGER GENERATED ALWAYS AS (snapshot='{}') STORED
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS trim_empty_stores AFTER INSERT ON script_store WHEN new.empty BEGIN
        DELETE FROM script_store WHERE rowid IN
          (SELECT rowid FROM script_store WHERE empty ORDER BY rowid DESC LIMIT -1 OFFSET 64);
      END;
      CREATE TRIGGER IF NOT EXISTS trim_saved_stores AFTER INSERT ON script_store WHEN NOT new.empty BEGIN
        DELETE FROM script_store WHERE rowid IN
          (SELECT rowid FROM script_store WHERE NOT empty ORDER BY rowid DESC LIMIT -1 OFFSET 32);
      END;
    `)
    if (!config.journalExpected && this.db.prepare('SELECT 1 FROM script_store LIMIT 1').get()) {
      throw new Error('Unexpected store history')
    }
  }

  // Recent empty sessions are remembered for restart notices, and the sessions that saved last keep their work.
  // No session can clear what another has left, and every worker of a Dot is a new one.
  loadStore(scope: string) {
    try {
      const row = this.db.prepare('SELECT worker,snapshot FROM script_store WHERE scope=?').get(scope)
      const store = row ? JSON.parse(String(row.snapshot)) : {}
      if (!store || Array.isArray(store) || typeof store !== 'object') throw new Error()
      return { store: store as Record<string, unknown>, first: !row, restarted: !!row && row.worker !== this.incarnation }
    } catch {
      fatal('Cannot load script store')
    }
  }

  // Scripts of one session can overlap: put this script's changes into what is saved now, not into what it started from.
  saveStore(scope: string, writes: { set: Record<string, unknown>, delete: string[] }) {
    const next = { ...this.loadStore(scope).store, ...writes.set }
    for (const key of writes.delete) delete next[key]
    const snapshot = JSON.stringify(next)
    try {
      this.db.prepare('INSERT OR REPLACE INTO script_store(scope,worker,snapshot) VALUES (?,?,?)')
        .run(scope, this.incarnation, snapshot)
    } catch {
      fail('busy', 'Cannot save script store. Check inner effects before retrying.')
    }
  }

  get(key: 'job' | 'op', value: string) {
    try {
      return this.db.prepare('SELECT * FROM operations WHERE ' + key + '=?').get(value) as Row | undefined
    } catch {
      fatal('Journal read failed')
    }
  }

  // Stream up to the lookahead row: a tiny answer may fit only one job.
  *list(offset: number) {
    try {
      const rows = this.db.prepare('SELECT op,incarnation,job,shell,shellVersion,outcome FROM operations ' +
        'WHERE job IS NOT NULL ORDER BY rowid DESC LIMIT 1001 OFFSET ?').iterate(offset)
      for (const row of rows) yield row as StatusRow
    } catch {
      fatal('Journal list failed')
    }
  }

  // Record only validated files. If the worker disappears before finish(),
  // no observation here can be mistaken for an end-of-command match.
  recordStart(op: string, inputs: Tracked[], outputs?: Tracked[]) {
    const result = this.db.prepare('UPDATE operations SET tracked=?, produced=? WHERE op=? AND incarnation=? AND outcome IS NULL')
      .run(JSON.stringify(inputs), outputs ? JSON.stringify(outputs) : null, op, this.incarnation)
    if (result.changes !== 1) fail('busy', 'Cannot record command inputs')
  }

  // Bound lookups independently of the number of commands in a long-lived grant.
  recentBuilds() {
    // Equality on the partial index leaves its implicit rowid in reservation order.
    return this.db.prepare('SELECT job, produced, outcome FROM operations WHERE (produced IS NOT NULL)=1 ORDER BY rowid DESC LIMIT 32')
      .all() as { job: string, produced: string, outcome: string | null }[]
  }

  recentPassingTracked(): readonly PassingCheck[] {
    // Edits do not change the 32 passing checks. Do not scan a long operation history on every edit.
    // finish() drops the cache if a local completion can enter it; data_version covers other connections.
    const revision = Number(this.db.prepare('PRAGMA data_version').get()!.data_version)
    if (this.passing?.revision === revision) return this.passing.rows
    const rows = this.db.prepare("SELECT op, job, tracked, produced FROM operations " +
      "WHERE job IS NOT NULL AND tracked IS NOT NULL " +
      "AND json_extract(outcome,'$.status')='exited' AND json_extract(outcome,'$.code')=0 " +
      'ORDER BY rowid DESC LIMIT 32').all() as PassingCheck[]
    // Keep large path lists out of the resident worker. This bounds retention, not the returned evidence.
    const chars = rows.reduce((n, r) => n + r.op.length + r.job.length + r.tracked.length + (r.produced?.length ?? 0), 0)
    this.passing = chars <= 64 * 1024 ? { revision, rows } : undefined
    return rows
  }

  // The operation history belongs to the grant, not to a script session.
  // Only signal work visible to review, never a running job of this worker.
  unresolved(edits: boolean, commands: boolean) {
    if (!edits && !commands) return false
    try {
      return !!this.db.prepare('SELECT 1 FROM operations WHERE outcome IS NULL AND incarnation<>? ' +
        'AND ((? AND file_path IS NOT NULL) OR (? AND job IS NOT NULL)) LIMIT 1')
        .get(this.incarnation, Number(edits), Number(commands))
    } catch {
      fatal('Cannot review prior work')
    }
  }

  // One bounded page. Omit unrelated command lines and command output.
  review(cursor: number | undefined, edits: boolean, commands: boolean) {
    try {
      return this.db.prepare('SELECT rowid AS id, op, job, file_path, incarnation, outcome, tracked, produced ' +
        'FROM operations WHERE rowid<? AND ((? AND file_path IS NOT NULL) OR ' +
        "(? AND job IS NOT NULL AND (tracked IS NOT NULL OR outcome IS NULL OR json_extract(outcome,'$.status') IS NOT 'exited' " +
        "OR json_extract(outcome,'$.code') IS NOT 0))) " +
        'ORDER BY rowid DESC LIMIT 9')
        .all(cursor ?? Number.MAX_SAFE_INTEGER, Number(edits), Number(commands)) as (Row & { id: number, file_path: string | null })[]
    } catch {
      fatal('Cannot review prior work')
    }
  }

  // Page backwards by reservation, not by offset: new edits cannot shift later pages.
  edits(max: number, cursor?: number, op?: string) {
    let rows
    try {
      const projection = "SELECT rowid AS id, op, file_path AS path, incarnation, json_extract(outcome,'$.version') AS version " +
        'FROM operations WHERE file_path IS NOT NULL AND job IS NULL '
      rows = op ? this.db.prepare(projection + 'AND op=?').all(op)
        : this.db.prepare(projection + 'AND rowid<? ORDER BY rowid DESC LIMIT 101').all(cursor ?? Number.MAX_SAFE_INTEGER)
    } catch {
      fatal('Cannot read edit history')
    }
    const edits = []
    let bytes = size({ edits: [], nextCursor: Number.MAX_SAFE_INTEGER })
    let last: number | null = null
    for (const row of rows) {
      const entry = { op: row.op, path: row.path, ...this.editState(row.incarnation, row.version) }
      bytes += size(entry) + 1
      if (bytes > max || edits.length === 100) {
        if (!edits.length) fail('too_large', 'Edit receipt too large', op ? {} : { nextCursor: Number(row.id) })
        return { edits, nextCursor: last }
      }
      edits.push(entry)
      last = Number(row.id)
    }
    return { edits, nextCursor: null }
  }

  // Edit status from columns already read, shared by edit history and review.
  // An unfinished edit of the current worker is pending; one left by an
  // earlier worker is unknown. Version appears only once the edit is saved.
  editState(incarnation: unknown, version: unknown) {
    const status = version ? 'saved' : incarnation === this.incarnation ? 'pending' : 'unknown'
    return { status, ...(version ? { version } : {}) }
  }

  reserve(op: string, fingerprint: string, job?: string, shell?: string, version?: string, path?: string) {
    // Single autocommitted insert. Nothing may start until this returns.
    try {
      this.db.prepare('INSERT INTO operations(op,fingerprint,incarnation,job,shell,shellVersion,file_path) VALUES (?,?,?,?,?,?,?)')
        .run(op, fingerprint, this.incarnation, job ?? null, shell ?? null, version ?? null, path ?? null)
    } catch {
      fail('busy', 'Cannot reserve operation')
    }
  }

  release(op: string) {
    try {
      const result = this.db.prepare('DELETE FROM operations WHERE op=? AND incarnation=? AND outcome IS NULL')
        .run(op, this.incarnation)
      if (result.changes !== 1) throw new Error('Missing reservation')
    } catch {
      fatal('Cannot release reservation')
    }
  }

  finish(op: string, outcome: Result, tracked?: Tracked[], produced?: Tracked[]) {
    try {
      const result = this.db.prepare('UPDATE operations SET outcome=?, tracked=?, produced=? WHERE op=? AND incarnation=? AND outcome IS NULL')
        .run(JSON.stringify(outcome), tracked ? JSON.stringify(tracked) : null, produced ? JSON.stringify(produced) : null, op, this.incarnation)
      if (result.changes !== 1) throw new Error('Missing reservation')
      // Leave unusual codes to SQLite's JSON rules (false compares equal to 0).
      if (tracked && outcome.status === 'exited' &&
          (typeof outcome.code !== 'number' || outcome.code === 0)) this.passing = undefined
    } catch {
      fatal('Cannot record outcome')
    }
  }

  result(row: StatusRow): Result | undefined {
    if (row.outcome !== null) return JSON.parse(row.outcome)
  }
}

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fail, fatal, recordInUse, size } from './protocol.ts'
import type { Tracked } from './inputs.ts'
import type { Config, Result } from './protocol.ts'

export type Row = {
  op: string, fingerprint: string, incarnation: string, job: string | null,
  outcome: string | null, tracked?: string | null, produced?: string | null, shell: string | null, shellVersion: string | null
}

export type StatusRow = Pick<Row, 'op' | 'incarnation' | 'job' | 'shell' | 'shellVersion' | 'outcome'>

// Pi's own limit for the keys and values one session stores (MAX_STORE_TOTAL_CHARS), here without loading its runtime.
export const storeLimit = 1024 * 1024

// For the index and for its query alike: SQLite uses a partial index only when both say the same.
const passed = "(tracked IS NOT NULL)=1 AND json_extract(outcome,'$.status')='exited' AND json_extract(outcome,'$.code')=0"

// SQLite's primary result code.
const reason = (e: unknown) => Number((e as { errcode?: unknown }).errcode) & 255
// BUSY, LOCKED, NOMEM, READONLY, IOERR, FULL and CANTOPEN pass, for example once another program closes the file.
// Every other code means that the record itself is damaged.
export const temporary = (e: unknown) => [5, 6, 7, 8, 10, 13, 14].includes(reason(e))
function refuse(e: unknown, full = 'This call changed nothing. Free some space before you try again.', message = recordInUse): never {
  if (reason(e) === 13) fail('too_large', "The disk that holds Ilson's records is full. " + full)
  fail('busy', message)
}
function open(file: string) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA synchronous=FULL')
  return db
}

export class Journal {
  db: DatabaseSync
  incarnation: string
  private file: string
  // How operations ended that the file does not take now, by op. None for a reservation that was given up.
  // They are written again until it does. Only the end of this worker loses them.
  private ends = new Map<string, { outcome?: string, save: () => void }>()
  private retry?: NodeJS.Timeout

  constructor(config: Config) {
    this.incarnation = config.incarnation
    const file = this.file = join(config.stateDir, 'journal.db')
    if (config.journalExpected && !existsSync(file)) throw new Error('Unexpected journal state')
    this.db = open(file)
    const check = this.db.prepare('PRAGMA quick_check').get()
    if (check?.quick_check !== 'ok') throw new Error('Journal corrupt')
    // A truncated existing journal must not be mistaken for a new grant.
    if (!config.journalExpected) this.db.exec('CREATE TABLE IF NOT EXISTS operations (' +
      'op TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, incarnation TEXT NOT NULL, job TEXT UNIQUE, ' +
      'shell TEXT, shellVersion TEXT, outcome TEXT CHECK (json_valid(outcome)), ' +
      // Private file metadata: never part of the outcome, which is replayed as it is.
      'file_path TEXT, tracked TEXT, produced TEXT) STRICT')
    const row = this.db.prepare('SELECT op,fingerprint,incarnation,job,shell,shellVersion,outcome FROM operations LIMIT 1').get()
    if (row && !config.journalExpected) throw new Error('Unexpected journal history')
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS build_history ON operations((produced IS NOT NULL)) WHERE (produced IS NOT NULL)=1;
      CREATE INDEX IF NOT EXISTS passing_history ON operations((tracked IS NOT NULL)) WHERE ${passed};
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

  private write(sql: string, ...values: (string | null)[]) {
    try { return this.db.prepare(sql).run(...values) } catch (e) {
      // This handle was opened while another program let others only read the file, and it stays that way. A new one can write.
      if (reason(e) !== 8) throw e
      const db = open(this.file)
      this.db.close()
      this.db = db
      return db.prepare(sql).run(...values)
    }
  }

  private end(op: string, outcome: string | undefined, write: () => void, error: string) {
    try {
      write()
      this.ends.delete(op)
    } catch (e) {
      if (!temporary(e)) fatal(error)
      this.ends.set(op, { outcome, save: () => this.end(op, outcome, write, error) })
      this.retry ??= setTimeout(() => {
        this.retry = undefined
        try { this.saveEnds() } catch { /* This worker is ending. */ }
      }, 1000).unref()
    }
  }
  private saveEnds() {
    for (const { save } of this.ends.values()) save()
  }
  // The rows as they are once every end is written.
  private *ended<T extends object>(rows: Iterable<T>) {
    for (const row of rows) {
      const end = this.ends.get((row as unknown as Row).op)
      if (!end) yield row
      else if (end.outcome) yield { ...row, outcome: end.outcome }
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
    // The script kept to the limit with what it started from, not with what another one saved meanwhile.
    if (Object.keys(writes.set).length && Object.entries(next).reduce((n, [key, value]) => n + key.length + JSON.stringify(value).length, 0) > storeLimit) {
      fail('too_large', `Nothing was stored: with what another script of this session saved meanwhile it would exceed ${storeLimit} characters of JSON. ` +
        'Delete keys with store(key, undefined). Check inner effects before retrying.')
    }
    const snapshot = JSON.stringify(next)
    try {
      this.write('INSERT OR REPLACE INTO script_store(scope,worker,snapshot) VALUES (?,?,?)', scope, this.incarnation, snapshot)
    } catch (e) {
      refuse(e, 'Nothing was stored. Check inner effects before retrying.', 'Cannot save script store. Check inner effects before retrying.')
    }
  }

  get(key: 'job' | 'op', value: string) {
    try {
      const [row] = this.ended(this.db.prepare('SELECT * FROM operations WHERE ' + key + '=?').all(value))
      return row as Row | undefined
    } catch {
      fatal('Journal read failed')
    }
  }

  // Stream up to the lookahead row: a tiny answer may fit only one job.
  *list(cursor?: number) {
    try {
      const rows = this.db.prepare('SELECT rowid AS id,op,incarnation,job,shell,shellVersion,outcome FROM operations ' +
        'WHERE job IS NOT NULL AND rowid<? ORDER BY rowid DESC LIMIT 1001').iterate(cursor || Number.MAX_SAFE_INTEGER)
      yield* this.ended(rows) as Iterable<StatusRow & { id: number }>
    } catch {
      fatal('Journal list failed')
    }
  }

  // Record only validated files. If the worker disappears before finish(),
  // no observation here can be mistaken for an end-of-command match.
  recordStart(op: string, inputs: Tracked[], outputs?: Tracked[]) {
    try {
      const result = this.write('UPDATE operations SET tracked=?, produced=? WHERE op=? AND incarnation=? AND outcome IS NULL',
        JSON.stringify(inputs), outputs ? JSON.stringify(outputs) : null, op, this.incarnation)
      if (result.changes !== 1) throw new Error('Missing reservation')
    } catch (e) { refuse(e) }
  }

  // Bound lookups independently of the number of commands in a long-lived grant.
  recentBuilds() {
    // Equality on the partial index leaves its implicit rowid in reservation order.
    return this.db.prepare('SELECT job, produced, outcome FROM operations WHERE (produced IS NOT NULL)=1 ORDER BY rowid DESC LIMIT 32')
      .all() as { job: string, produced: string, outcome: string | null }[]
  }

  // Read on every edit. Only commands are tracked.
  recentPassingTracked() {
    return this.db.prepare('SELECT op, tracked, produced FROM operations WHERE ' + passed + ' ORDER BY rowid DESC LIMIT 32')
      .all() as { op: string, tracked: string, produced: string | null }[]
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

  // The edits an earlier worker did not finish, the latest first.
  openEdits() {
    return this.db.prepare('SELECT op, file_path AS path FROM operations WHERE outcome IS NULL AND file_path IS NOT NULL ' +
      'AND incarnation<>? ORDER BY rowid DESC LIMIT 32').all(this.incarnation) as { op: string, path: string }[]
  }

  // One bounded page. Omit unrelated command lines and command output.
  // A call named by op or job is part of it even when nothing about that call is in doubt.
  review(cursor: number | undefined, edits: boolean, commands: boolean, op?: string, job?: string) {
    const named = op ?? job
    try {
      return [...this.ended(this.db.prepare('SELECT rowid AS id, op, job, file_path, incarnation, outcome, tracked, produced ' +
        'FROM operations WHERE ' + (op ? 'op=?' : job ? 'job=?' : 'rowid<?') + ' AND ((? AND file_path IS NOT NULL) OR ' +
        "(? AND job IS NOT NULL AND (? OR tracked IS NOT NULL OR outcome IS NULL OR json_extract(outcome,'$.status') IS NOT 'exited' " +
        "OR json_extract(outcome,'$.code') IS NOT 0))) " +
        'ORDER BY rowid DESC LIMIT 9')
        .all(named ?? (cursor || Number.MAX_SAFE_INTEGER), Number(edits), Number(commands), Number(!!named)))] as
        (Row & { id: number, file_path: string | null })[]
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
        : this.db.prepare(projection + 'AND rowid<? ORDER BY rowid DESC LIMIT 101').all(cursor || Number.MAX_SAFE_INTEGER)
    } catch {
      fatal('Cannot read edit history')
    }
    const edits = []
    let bytes = size({ edits: [], nextCursor: null })
    let last: number | null = null
    for (const [i, row] of [...this.ended(rows)].entries()) {
      const entry = { op: row.op, path: row.path, ...this.editState(row.incarnation, row.version ?? JSON.parse(String(row.outcome ?? '{}')).version) }
      bytes += size(entry) + Number(i > 0)
      // Only a page that another row follows names a cursor instead of null.
      const cursorExtra = i + 1 < rows.length ? String(row.id).length - 4 : 0
      if (bytes + cursorExtra > max || edits.length === 100) {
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
      this.saveEnds()
      this.write('INSERT INTO operations(op,fingerprint,incarnation,job,shell,shellVersion,file_path) VALUES (?,?,?,?,?,?,?)',
        op, fingerprint, this.incarnation, job ?? null, shell ?? null, version ?? null, path ?? null)
    } catch (e) { refuse(e) }
  }

  release(op: string) {
    this.end(op, undefined, () => {
      const result = this.write('DELETE FROM operations WHERE op=? AND incarnation=? AND outcome IS NULL', op, this.incarnation)
      if (result.changes !== 1) throw new Error('Missing reservation')
    }, 'Cannot release reservation')
  }

  finish(op: string, outcome: Result, tracked?: Tracked[], produced?: Tracked[]) {
    const json = JSON.stringify(outcome)
    this.end(op, json, () => {
      const result = this.write('UPDATE operations SET outcome=?, tracked=?, produced=? WHERE op=? AND incarnation=? AND outcome IS NULL',
        json, tracked ? JSON.stringify(tracked) : null, produced ? JSON.stringify(produced) : null, op, this.incarnation)
      if (result.changes !== 1) throw new Error('Missing reservation')
    }, 'Cannot record outcome')
  }

  result(row: StatusRow): Result | undefined {
    if (row.outcome !== null) return JSON.parse(row.outcome)
  }
}

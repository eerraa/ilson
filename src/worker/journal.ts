import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fail, fatal } from './protocol.ts'
import type { Config, Result } from './protocol.ts'

export type Row = {
  op: string, fingerprint: string, incarnation: string, job: string | null,
  outcome: string | null, shell: string | null, shellVersion: string | null
}

export class Journal {
  db: DatabaseSync
  incarnation: string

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
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS script_store (
        scope TEXT PRIMARY KEY, worker TEXT NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
        empty INTEGER GENERATED ALWAYS AS (snapshot='{}') STORED
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS trim_empty_stores AFTER INSERT ON script_store WHEN new.empty BEGIN
        DELETE FROM script_store WHERE rowid IN
          (SELECT rowid FROM script_store WHERE empty ORDER BY rowid DESC LIMIT -1 OFFSET 64);
      END;
    `)
    if (!config.journalExpected && this.db.prepare('SELECT 1 FROM script_store LIMIT 1').get()) {
      throw new Error('Unexpected store history')
    }
  }

  // A grant has one journal and admits only one script at a time. Remember
  // recent empty sessions for restart notices without evicting saved work.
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

  saveStore(scope: string, snapshot: string) {
    if (snapshot !== '{}' && this.db.prepare(
      'SELECT 1 FROM script_store WHERE scope<>? AND NOT empty LIMIT 1 OFFSET 31').get(scope)) {
      fail('too_large', '32 saved sessions per grant. Clear unused keys with store(key, undefined).')
    }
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

  list(offset: number) {
    try {
      return this.db.prepare('SELECT * FROM operations WHERE job IS NOT NULL ORDER BY rowid DESC LIMIT 1001 OFFSET ?')
        .all(offset) as Row[]
    } catch {
      fatal('Journal list failed')
    }
  }

  reserve(op: string, fingerprint: string, job?: string, shell?: string, version?: string) {
    // Single autocommitted insert. Nothing may start until this returns.
    try {
      this.db.prepare('INSERT INTO operations(op,fingerprint,incarnation,job,shell,shellVersion) VALUES (?,?,?,?,?,?)')
        .run(op, fingerprint, this.incarnation, job ?? null, shell ?? null, version ?? null)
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

  finish(op: string, outcome: Result) {
    try {
      const result = this.db.prepare('UPDATE operations SET outcome=? WHERE op=? AND incarnation=? AND outcome IS NULL')
        .run(JSON.stringify(outcome), op, this.incarnation)
      if (result.changes !== 1) throw new Error('Missing reservation')
    } catch {
      fatal('Cannot record outcome')
    }
  }

  result(row: Row): Result | undefined {
    if (row.outcome !== null) return JSON.parse(row.outcome)
  }
}

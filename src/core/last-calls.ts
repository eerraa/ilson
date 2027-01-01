// When a call of each connection last went well and last failed, so that a lost connection can be told from a quiet one.
// Kept by connection ID, so it goes with the connection. A failure also goes to engine.jsonl, by its number alone.
import type { DatabaseSync } from 'node:sqlite'
import { engineLog } from '../log.ts'

export const callKeys = ['last-call:', 'last-failure:', 'last-status:'] as const
const [good, failed, code] = callKeys
const every = 30_000, minute = 60_000

export function callNotes(db: DatabaseSync, now: () => number) {
  const noted = new Map<string, number>(), logged = new Map<number, { at: number, more: number }>()
  const write = (name: string, id: string, value: number) =>
    db.prepare('INSERT OR REPLACE INTO numbers SELECT ?,? FROM connections WHERE id=?').run(name + id, value, id)
  // status: the HTTP status, or 0 when the caller was gone before its answer was out.
  return (id: string | undefined, status: number, ms: number) => {
    const time = now(), fine = status >= 200 && status < 400
    try {
      // Either way: after the clock was set back, the time noted before lies ahead.
      if (id && fine && Math.abs(time - (noted.get(id) ?? 0)) >= every) {
        noted.set(id, time)
        write(good, id, time)
      } else if (id && !fine) {
        write(failed, id, time)
        write(code, id, status)
        // The next good call counts at once, or the connection would look lost for as long as good ones are not noted.
        noted.delete(id)
      }
    } catch { /* A busy database must not cost a call. */ }
    if (fine) return
    // The first of its kind at once, then a count at most once a minute: anybody can cause a 401.
    const seen = logged.get(status)
    if (seen && Math.abs(time - seen.at) < minute) return void seen.more++
    engineLog(status ? 'Call refused' : 'Caller gone before the answer', { status, ms, ...(seen?.more && { more: seen.more }) })
    logged.set(status, { at: time, more: 0 })
  }
}

export function lastCalls(db: DatabaseSync, id: string) {
  const value = (name: string) => {
    const row = db.prepare('SELECT value FROM numbers WHERE name=?').get(name + id)
    return row === undefined ? undefined : Number(row.value)
  }
  const iso = (time?: number) => time === undefined ? null : new Date(time).toISOString()
  const at = value(failed)
  return { lastCallAt: iso(value(good)), lastFailure: at === undefined ? null : { at: iso(at), status: value(code) || null } }
}

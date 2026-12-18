import { discoveryGuide, efforts } from './effort.ts'
export { verificationGuide } from './effort.ts'
import type { DatabaseSync } from 'node:sqlite'

// Optional guidance only. No tool, permission or job state depends on these preferences.
// Absence means on, including homes created before this preference existed.
// A connection's own on or off choice, stored by connection UUID, overrides the global one.
const modeKey = (connection: string) => 'harness-mode:' + connection
export type HarnessMode = 'default' | 'on' | 'off'

export function harnessMode(db: DatabaseSync, id: string): HarnessMode {
  const value = db.prepare('SELECT value FROM numbers WHERE name=?').get(modeKey(id))?.value
  return value === 1 ? 'on' : value === 0 ? 'off' : 'default'
}

export function setHarnessMode(db: DatabaseSync, id: string, mode: HarnessMode) {
  if (mode === 'default') db.prepare('DELETE FROM numbers WHERE name=?').run(modeKey(id))
  else if (mode === 'on' || mode === 'off')
    db.prepare('INSERT OR REPLACE INTO numbers VALUES (?,?)').run(modeKey(id), mode === 'on' ? 1 : 0)
  else throw new Error('Invalid harness mode')
}

export function harnessEnabled(db: DatabaseSync, id?: string) {
  const mode = id === undefined ? 'default' : harnessMode(db, id)
  if (mode !== 'default') return mode === 'on'
  return !db.prepare("SELECT 1 FROM flags WHERE name='harness-off'").get()
}

export function setHarness(db: DatabaseSync, enabled: boolean) {
  db.exec(enabled ? "DELETE FROM flags WHERE name='harness-off'" : "INSERT OR IGNORE INTO flags VALUES ('harness-off')")
}

// A router that serves the guide records its own boot before its first heartbeat.
// Routers from before the guide never write this row, and every run has a new boot,
// so a marker from an earlier run never matches a live router.
const served = 'harness-guide:'
const revision = 'harness-revision:'
const currentRevision = 16

export function markHarnessServed(db: DatabaseSync, boot: string) {
  db.exec("DELETE FROM numbers WHERE name GLOB 'harness-revision:*'")
  db.prepare('INSERT INTO numbers VALUES (?,?)').run(revision + boot, currentRevision)
  db.prepare("DELETE FROM flags WHERE name GLOB 'harness-guide:*' AND name<>?").run(served + boot)
  db.prepare('INSERT OR IGNORE INTO flags VALUES (?)').run(served + boot)
}

// A router that stops on purpose removes only its own marker, so a home that never
// served a connection keeps no flags. Markers of other boots stay for the next start.
export function clearHarnessServed(db: DatabaseSync, boot: string) {
  db.prepare('DELETE FROM numbers WHERE name=?').run(revision + boot)
  db.prepare('DELETE FROM flags WHERE name=?').run(served + boot)
}

// Only meaningful for the boot of a router known to be live.
export function harnessServed(db: DatabaseSync, boot: string) {
  return !!db.prepare('SELECT 1 FROM flags WHERE name=?').get(served + boot)
}

// The CLI on disk can be newer than the running router. Only that boot can
// attest to its revision, independently of the optional guide preference.
export function harnessRevision(db: DatabaseSync, boot: string) {
  if (!harnessServed(db, boot)) return
  const value = db.prepare('SELECT value FROM numbers WHERE name=?').get(revision + boot)?.value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return 'V' + value
}

// Store a stable code by connection UUID, never by mutable label or caller metadata.
const codes = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5, ultra: 6, persistent: 7 }
const key = (connection: string) => 'harness-profile:' + connection
export function harnessProfile(db: DatabaseSync, id: string, value?: string) {
  if (value === 'default') db.prepare('DELETE FROM numbers WHERE name=?').run(key(id))
  else if (value !== undefined) {
    const choice = efforts.find(x => x === value)
    if (!choice) throw new Error('Invalid harness profile')
    db.prepare('INSERT OR REPLACE INTO numbers VALUES (?,?)').run(key(id), codes[choice])
  }
  const row = db.prepare('SELECT value FROM numbers WHERE name=?').get(key(id))
  return efforts.find(x => codes[x] === row?.value)
}

export function connectionGuide(db: DatabaseSync, id: string) {
  return harnessEnabled(db, id) ? discoveryGuide(harnessProfile(db, id)) : ''
}

export function initializeGuide(db: DatabaseSync, id: string) {
  const guide = connectionGuide(db, id)
  if (!guide) return
  return 'Stay in approved scope. Stop on denial. Inspect root, edit, test and verify results. ' +
    'If uncertain, check files or pc_job before retrying with identical op and args. ' + guide
}

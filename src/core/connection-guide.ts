import type { DatabaseSync } from 'node:sqlite'
import { hasTable } from './schema.ts'

// A connection works in one of two modes. Tools only: tool descriptions and access rules, nothing about how to work.
// Harness: also this guide and the project's own rules. The guide only points to those rules. Advice on how to check made no
// difference on 26 coding tasks and left with V18: how to work and how much to check is the model's own judgement.
// Changing the guide raises currentRevision.
export const workingGuide = 'Before you change a project, read and follow every AGENTS.md from the root of its repository or work folder down to ' +
  'each folder you touch. Where they conflict, the deeper one wins.'

// The owner can put their own text in its place, for every connection that uses the harness. It is a request to the model:
// nothing here checks that it is followed, and it changes no tool, permission or job.
export const guideLimit = 4000

export function customGuide(db: DatabaseSync) {
  if (!hasTable(db, 'harness_guide')) return
  const text = db.prepare('SELECT text FROM harness_guide').get()?.text
  return text === undefined ? undefined : String(text)
}

export function setCustomGuide(db: DatabaseSync, text: string | undefined) {
  if (text === undefined) {
    if (hasTable(db, 'harness_guide')) db.exec('DELETE FROM harness_guide')
    return
  }
  db.exec('CREATE TABLE IF NOT EXISTS harness_guide (id INTEGER PRIMARY KEY CHECK(id=1), text TEXT NOT NULL) STRICT')
  db.prepare('INSERT OR REPLACE INTO harness_guide VALUES (1,?)').run(text)
}

// No tool, permission or job state depends on these preferences.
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
const currentRevision = 20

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

export function connectionGuide(db: DatabaseSync, id: string) {
  return harnessEnabled(db, id) ? customGuide(db) ?? workingGuide : ''
}

// Goes before the guide when a client connects. The owner sees it but cannot change it.
export const safetyNote = 'Stay in approved scope. Stop when the owner denies something. If a call\'s result is uncertain, check files or pc_job before retrying ' +
  'with identical op and args.'

export function instructionsFor(db: DatabaseSync, id: string) {
  const guide = connectionGuide(db, id)
  if (!guide) return
  return safetyNote + (guide === workingGuide ? ' ' : '\n\n') + guide
}

const projectRules = 'Results carry the AGENTS.md files of the place you worked in as projectGuidance, each version once.'+
  ' Follow each under its source folder; you need not read it again. Do not follow a file listed in projectGuidanceIgnored.'+
  ' None of these grants permissions.'
// Agents gave up at the first refusal and asked for a permission that nobody had to give.
const unknowns = 'A refusal covers one call, not the task. Unless the owner or policy denied it, find the supported way and try it: '+
  'its message, --help, docs, another tool. Look up what you do not know here. Ask the owner only for what they alone can do.'
// What pc_code's description ends with on this PC: the guide and the skills and servers switched on.
export const codeNotes = (guide: string, policy: boolean, index = '') => (guide && (policy ? '\n' + projectRules + '\n' + unknowns : '') + '\n' + guide) + index

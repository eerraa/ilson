import { Refused, refuse, withManagement } from './management-state.ts'
// Local owner UI. Trusted folders and the per-connection guide preference of one active connection.
// Every change is a reviewed plan, rechecked in the apply transaction against the same baseline.
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { readPolicy } from './policy-store.ts'
import { planCeiling, planGrant } from './cli.ts'
import { editionKey, issueManaged, lastingKey, managedAgents } from './grant-life.ts'
import { agentPattern, ceilingFolder } from './grants.ts'
import { harnessEnabled, harnessMode, setHarnessMode } from './harness.ts'
import { display } from './inventory.ts'
import { hash, type Ceiling } from './state.ts'
import { connectionTasks } from './task-monitor.ts'

const token = z.string().regex(/^[\w-]{43}$/)
const connectionKey = z.string().regex(/^[\w-]{12}$/)
// A drive root such as D:\ is a valid request. ceilingFolder() decides whether it is allowed.
const folderPath = z.string().regex(/^[a-z]:[\\/][^:\x00-\x1f]*$/i)
const agentId = z.string().regex(agentPattern).refine(s => display(s) === s)
const request = z.discriminatedUnion('action', [
  z.strictObject({ action:z.literal('preferences'), key:connectionKey }),
  // No agent adds a trusted agent, an agent moves it, and folder null with an agent stops trusting it.
  z.strictObject({ action:z.literal('trust'), key:connectionKey, baseline:token, folder:folderPath.nullable(),
    agent:agentId.optional(), revision:token.optional() }),
  z.strictObject({ action:z.literal('guide'), key:connectionKey, baseline:token,
    harness:z.enum(['default','on','off']), revision:token.optional() }),
])
type Input = z.infer<typeof request>
type Folder = Ceiling['folders'][number]

const installation = () => resolve(import.meta.dirname, '..')

function activeConnection(db: DatabaseSync, key: string) {
  const matches = db.prepare('SELECT * FROM connections WHERE activated AND NOT revoked ORDER BY rowid').all()
    .filter(row => hash(String(row.id)).slice(0, 12) === key)
  if (matches.length !== 1) refuse('inactive')
  return matches[0]!
}

// Binds a review to the connection identity and definition, all its grants, running tasks and both guide modes.
function snapshot(db: DatabaseSync, key: string, time: number) {
  const row = activeConnection(db, key)
  const id = String(row.id)
  const ceiling: Ceiling = JSON.parse(String(row.ceiling))
  const grants = db.prepare('SELECT * FROM grants WHERE connection=? ORDER BY rowid').all(id)
  const trusted = managedAgents(db, id, 'trust')
  const tasks = connectionTasks(db, key, time)
  const modes = { harness:harnessMode(db, id), effective:harnessEnabled(db, id), global:harnessEnabled(db) }
  const baseline = hash(JSON.stringify(['preferences', key, row, grants, trusted, tasks.revision, tasks.available, modes]))
  return { id, row, ceiling, trusted, tasks, modes, baseline }
}
type Snapshot = ReturnType<typeof snapshot>

function identity(db: DatabaseSync, id: string, agent: string) {
  const row = db.prepare('SELECT root,dev,ino FROM grants WHERE connection=? AND agent=?').get(id, agent)
  return row ? { path:String(row.root), dev:String(row.dev), ino:String(row.ino) } : undefined
}

const same = (a: Folder, b: Folder) => a.dev === b.dev && a.ino === b.ino

// An agent ID is never reused in a connection, also after its grant ended or its record moved.
function nextAgent(db: DatabaseSync, id: string) {
  const used = (agent: string) =>
    !!db.prepare('SELECT 1 FROM grants WHERE connection=? AND agent=?').get(id, agent) ||
    !!db.prepare('SELECT 1 FROM flags WHERE name=?').get(lastingKey(id, agent)) ||
    !!db.prepare('SELECT 1 FROM numbers WHERE name=?').get(editionKey(id, agent))
  for (let n = 1; ; n++) if (!used('trusted-' + n)) return 'trusted-' + n
}

function running(state: Snapshot, agent: string) {
  return state.tasks.available ? state.tasks.tasks.filter(task => task.agent === agent).length : null
}

function trust(db: DatabaseSync, input: Extract<Input, { action:'trust' }>, state: Snapshot, now: () => number) {
  const { id, ceiling, trusted } = state
  const current = input.agent === undefined ? undefined : trusted.find(item => item.agent === input.agent)
  if (input.agent !== undefined && !current) refuse('changed')
  const previous = current ? identity(db, id, current.agent) : undefined
  if (current && !previous) refuse('changed')

  if (input.folder === null) {
    if (!current) refuse('invalid')
    // Ends only this agent. The ceiling and every other grant stay as they are.
    const ending = planGrant(db, ['end', id, current.agent], installation())
    const revision = hash(JSON.stringify(['trust', state.baseline, current.agent, null, previous]))
    if (input.revision) {
      if (revision !== input.revision) refuse('changed')
      ending.commit(now())
      return { status:'ok', applied:true }
    }
    return { status:'ok', revision, agent:current.agent, folder:null, previous:previous!.path,
      addsFolder:false, enablesWrite:false, running:running(state, current.agent) }
  }

  let folder: Folder
  try { folder = ceilingFolder(db, input.folder, installation()) }
  catch { return refuse('folder') }
  if (previous && same(previous, folder)) refuse('unchanged')
  for (const other of trusted) {
    if (other.agent === current?.agent) continue
    const used = identity(db, id, other.agent)
    if (!used) refuse('changed')
    if (same(used, folder)) refuse('duplicateFolder')
  }
  // issueManaged() requires the exact ceiling entry. A spelling or identity mismatch is a changed folder.
  const exact = ceiling.folders.find(f => f.path === folder.path && same(f, folder))
  if (!exact && ceiling.folders.some(f => f.path === folder.path || same(f, folder))) refuse('folder')
  const addsFolder = !exact
  const enablesWrite = !ceiling.write
  const next: Ceiling = { ...ceiling, folders:addsFolder ? [...ceiling.folders, folder] : ceiling.folders, write:true }
  const plan = addsFolder || enablesWrite ? planCeiling(db, id, next) : undefined
  // Adding a folder or write access never retires a grant. Refuse instead of ending one silently.
  if (plan?.affected.length) refuse('changed')
  const agent = current?.agent ?? nextAgent(db, id)
  const revision = hash(JSON.stringify(['trust', state.baseline, input.agent ?? null, agent, folder, previous ?? null, next]))
  if (input.revision) {
    if (revision !== input.revision) refuse('changed')
    plan?.commit()
    issueManaged(db, id, agent, exact ?? folder, 'trust', now(), !!current)
    return { status:'ok', applied:true }
  }
  return { status:'ok', revision, agent, folder:folder.path, previous:previous?.path ?? null,
    addsFolder, enablesWrite, running:current ? running(state, agent) : 0 }
}

function guide(db: DatabaseSync, input: Extract<Input, { action:'guide' }>, state: Snapshot) {
  if (input.harness === state.modes.harness) refuse('unchanged')
  const effective = input.harness === 'default' ? state.modes.global : input.harness === 'on'
  const revision = hash(JSON.stringify(['guide', state.baseline, input.harness]))
  if (!input.revision) return { status:'ok', revision, harness:input.harness, effective }
  if (revision !== input.revision) refuse('changed')
  setHarnessMode(db, state.id, input.harness)
  return { status:'ok', applied:true }
}

function plan(db: DatabaseSync, input: Input, now: () => number) {
  const state = snapshot(db, input.key, now())
  if (input.action === 'preferences') {
    return { status:'ok', baseline:state.baseline, folders:state.ceiling.folders.map(folder => folder.path),
      trusted:state.trusted.map(item => ({ agent:item.agent, folder:item.root })), ...state.modes }
  }
  if (input.action==='trust' && readPolicy(db,state.id)) refuse('changed')
  if (input.baseline !== state.baseline) refuse('changed')
  return input.action === 'trust' ? trust(db, input, state, now) : guide(db, input, state)
}

// Replies are JSON for the manager. Callers check `status` before reading other fields.
export function managePreferences(step: string, data: unknown, now: () => number = Date.now): Record<string, any> {
  try {
    const input = request.parse(data)
    const apply = step === 'apply'
    if (input.action === 'preferences' ? step !== 'inspect' :
        (!apply && step !== 'preview') || apply !== !!input.revision) refuse('invalid')
    return withManagement(apply, 'unavailable', db => plan(db, input, now))
  } catch (e) {
    if (e instanceof Refused) return { status:e.message }
    if (e instanceof Error && (e.message === 'No open grant' || e.message === 'Inactive preset')) return { status:'changed' }
    if (e instanceof Error && e.message === 'Outside ceiling') return { status:'folder' }
    return { status:'invalid' }
  }
}

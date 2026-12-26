import './register-work.ts'
import { Refused, refuse, withManagement } from './management-state.ts'
// Local operator only. Approval codes enter via stdin and never appear in the response or argv.
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { syncCustom } from './core/sync-store.ts'
import { harnessEnabled } from './core/connection-guide.ts'
import { managePolicy, pairingPolicy, pairingWorkspace, pairingWorkspacePolicy } from './policy-management.ts'
import { createWorkspace, proposeWorkspace } from './default-workspace.ts'
import { manageGuidance } from './guidance-management.ts'
import { describePolicy, policySummary, savePolicy } from './core/policy-store.ts'
import { managePreferences } from './connection-preferences.ts'
import { issueManaged, managedAgents } from './core/grant-life.ts'
import { approveConnection, planCeiling, planRelabel, revokeConnection } from './cli.ts'
import { ceilingFolder } from './grants.ts'
import { display, inventoryRows } from './inventory.ts'
import { running } from './marks.ts'
import { config, enrollment, hash, homePath, routerStatus, stopped, type Ceiling } from './state.ts'
import { connectionTasks } from './task-monitor.ts'
import { isCatalogProgram } from './worker/catalog-program.ts'
import { drainCleanup } from './connection-cleanup.ts'
import { deleteConnection, deletionState } from './core/delete-connection.ts'

const token = z.string().regex(/^[\w-]{43}$/)
const connectionKey = z.string().regex(/^[\w-]{12}$/)
const change = { revision: token.optional() }
const connectionLabel = z.string().refine(name => display(name) === name && name !== '—')
const folderList = z.array(z.string().regex(/^[a-z]:[\\/][^:\x00-\x1f]*$/i))
const limits = { fullAccess:z.boolean().optional(), write:z.boolean(), commands:z.enum(['none','named','all']) }
const request = z.discriminatedUnion('action', [
  z.strictObject({ action:z.literal('inspect') }),
  z.strictObject({ action:z.literal('details'), key:connectionKey }),
  z.strictObject({ ...change, action:z.literal('revoke'), key:connectionKey }),
  z.strictObject({ ...change, action:z.literal('delete'), key:connectionKey }),
  z.strictObject({ ...change, ...limits, action:z.literal('scope'), key:connectionKey, baseline:token, folders:folderList }),
  z.strictObject({ ...change, action:z.literal('relabel'), key:connectionKey, baseline:token, label:connectionLabel }),
  z.strictObject({ ...change, action:z.literal('address'), address:z.string().min(1).max(2048) }),
  // The MCP server's local listening port. Range and reserved ports are refused with their own statuses below.
  z.strictObject({ ...change, action:z.literal('port'), port:z.int().min(1).max(65535) }),
  z.strictObject({ ...change, action:z.literal('open') }),
  z.strictObject({ ...change, action:z.literal('close') }),
  z.strictObject({ ...change, action:z.literal('deny'), key:token }),
  z.strictObject({ ...change, action:z.literal('approve'), code:z.string().max(10),
    label:connectionLabel, preset:z.enum(['full','auto','read']).optional(),
    folders:folderList, ...limits }),
])
type Input = z.infer<typeof request>

function settings() {
  const path = join(homePath(), 'config.json')
  const file = lstatSync(path, { throwIfNoEntry:false })
  if (file && !file.isFile()) refuse('config')
  const original = file ? readFileSync(path, 'utf8') : undefined
  try {
    const parsed = config(undefined, false)
    return { path, original, ...parsed }
  } catch { return refuse('config') }
}

// The local web manager reserves this port and falls back if it is busy.
export const reservedPort = 24025

// Changes only the named keys. Unknown values, the public address and anything else in the file stay as they are.
function saveSettings(previous: ReturnType<typeof settings>, change: { publicUrl: string } | { port: number }) {
  const { path, original } = previous
  const temp = path + '.' + randomUUID() + '.tmp'
  const values = { ...JSON.parse(original ?? '{}'), ...change }
  writeFileSync(temp, JSON.stringify(values, null, 2) + '\n', { flag:'wx', mode:0o600 })
  try {
    if (settings().original !== original) refuse('stale')
    renameSync(temp, path)
  } finally {
    if (lstatSync(temp, { throwIfNoEntry:false })) unlinkSync(temp)
  }
}

function scopeFolders(db: DatabaseSync, paths: string[], previous?: Ceiling) {
  const seen = new Set<string>()
  return paths.map(value => {
    let folder
    try { folder = ceilingFolder(db, value, resolve(import.meta.dirname, '..')) }
    catch { return refuse('folder') }
    const identity = folder.dev + '/' + folder.ino
    if (seen.has(identity)) refuse('duplicateFolder')
    seen.add(identity)
    const retained = previous?.folders.find(f => f.path === value || f.path === folder.path)
    if (retained && (retained.dev !== folder.dev || retained.ino !== folder.ino || retained.path !== folder.path))
      refuse('replaced')
    return folder
  })
}

// Fixed codes only. Stored reasons can be free text from older versions.
const reasons: Record<string, string> = {
  'ended by owner':'owner', 'expired':'expired', 'outside ceiling':'ceiling', 'connection revoked':'revoked',
  'named program changed':'program', 'unverified named program':'program', 'protected or unavailable folder':'folder',
}

type Connection = ReturnType<typeof inventoryRows>[number]
type Tasks = ReturnType<typeof connectionTasks>['tasks']
// Owner-only detail for this PC's screen, like the ceiling folders above. The inventory keeps omitting paths.
// Masked identities cannot be safely attributed to individual folders or tasks.
function grantDetails(db: DatabaseSync, id: string, ceiling: Ceiling, connection: Connection, available: boolean, tasks: Tasks) {
  // Same transaction and rowid order as inventoryRows().
  const rows = db.prepare('SELECT agent,root,programs,ended,reason FROM grants WHERE connection=? ORDER BY rowid').all(id)
  if (rows.length !== connection.grants.length) throw new Error()
  return connection.grants.map((grant, i) => {
    const row = rows[i]!
    if (display(String(row.agent)) !== grant.agent) throw new Error()
    const names: string[] = JSON.parse(String(row.programs))
    const catalogs: string[] = [], programs: string[] = []
    for (const name of names) {
      const program = ceiling.programs.find(p => p.name === name)
      if (program && isCatalogProgram(program)) catalogs.push(display(name.slice(8)))
      else programs.push(display(name))
    }
    const masked = grant.agent === '—'
    return { agent:grant.agent, status:grant.status, root:masked ? null : String(row.root), write:grant.write, commands:grant.commands,
      catalogs, programs, expires:grant.expires,
      reason:row.ended ? reasons[String(row.reason)] ?? 'other' : null,
      running:available && !masked ? tasks.filter(task => task.agent === grant.agent).length : null }
  })
}

// The raw ID of a connection deleted in this transaction, for file cleanup after the commit. Never part of a reply.
type Deleted = { id?: string }

function details(db: DatabaseSync, input: Extract<Input, { action:'details' | 'revoke' | 'delete' | 'scope' | 'relabel' }>,
                 time: number, deleted: Deleted) {
  const matches = db.prepare('SELECT id FROM connections').all()
    .filter(row => hash(String(row.id)).slice(0, 12) === input.key)
  if (matches.length !== 1) refuse('changed')
  const id = String(matches[0]!.id)
  const row = db.prepare('SELECT c.*,clients.name FROM connections c JOIN clients ON clients.id=c.client WHERE c.id=?').get(id)
  if (!row || (input.action === 'revoke' && row.revoked)) refuse('changed')
  const [managed] = managedAgents(db,id,'full')
  const baseline = hash(JSON.stringify([row,managed]))
  if (input.action === 'relabel') {
    if (row.revoked || !row.activated || baseline !== input.baseline) refuse('changed')
    const commit = planRelabel(db, id, String(row.label), input.label)
    if (!commit) refuse('duplicate')
    const revision = hash(JSON.stringify(['relabel',baseline,input.label]))
    if (!input.revision) return { status:'ok', revision, previous:display(String(row.label)), label:input.label }
    if (revision !== input.revision) refuse('changed')
    commit()
    return { status:'ok', applied:true }
  }
  const connection = inventoryRows(db, time, id)[0]!
  const ceiling: Ceiling = JSON.parse(String(row.ceiling))
  const folders = ceiling.folders.map(folder => folder.path)
  const { available, tasks, revision: taskRevision } = connectionTasks(db, input.key, time)
  const summary = { status:'ok', connection, ...policySummary(db,id,time), fullAgent:managed?.agent ?? null, client:display(String(row.name)), folders, available, tasks }
  if (input.action === 'details') {
    const grants=grantDetails(db,id,ceiling,connection,available,tasks)
    const paused=summary.policy ? grants.filter(g=>g.status==='blocked' && !g.reason && g.expires>time).map(g=>g.agent) : []
    return {...summary,baseline,grants,paused,syncCustom:syncCustom(db,id),harness:harnessEnabled(db,id)}
  }

  // Bind the review to the full identity and definitions, including changes hidden by display masking.
  const grants = db.prepare('SELECT * FROM grants WHERE connection=? ORDER BY rowid').all(id)
  if (input.action === 'delete') {
    // Active, inactive and already revoked connections alike. The review shows what revoke shows.
    const revision = hash(JSON.stringify(['delete', row, managed ?? null, summary.policy, deletionState(db, id), grants,
      connection.grants, taskRevision]))
    if (!input.revision) return { ...summary, revision }
    if (revision !== input.revision) refuse('changed')
    deleteConnection(db, id)
    deleted.id = id
    return { status:'ok', applied:true }
  }
  if (input.action === 'scope') {
    if (summary.policy) refuse('changed')
    if (connection.state !== 'active' || input.baseline !== baseline) refuse('changed')
    const { write, commands } = input
    if (commands === 'all' && !write) refuse('write')
    const next = { ...ceiling, folders:scopeFolders(db, input.folders, ceiling), write, commands }
    const paths = next.folders.map(folder => folder.path)
    const full = input.fullAccess ?? (!!managed && commands==='all' && write && paths.length>0)
    if (full && (!paths.length || !write || commands!=='all')) refuse('invalid')
    const used = new Set(grants.map(g=>String(g.agent)))
    let newId='main'
    for (let number=2; used.has(newId); number++) newId='main-'+number
    const fullAgent = full ? managed?.agent ?? newId : null
    // A manual grant edit may have selected a subfolder. Preserve it on unrelated scope edits.
    const plan = planCeiling(db, id, next)
    const keepRoot = managed && paths[0]===folders[0] && !plan.affected.some(g=>g.agent===managed.agent)
    const fullFolder = full ? (keepRoot ? managed.root : paths[0]!) : null
    const moving = managed && fullFolder && managed.root!==fullFolder
      ? {agent:managed.agent, from:managed.root, to:fullFolder} : null
    if (write === ceiling.write && commands === ceiling.commands && paths.length === folders.length &&
        paths.every((path,i) => folders[i]===path) && full===!!managed && !moving) refuse('unchanged')
    const revision = hash(JSON.stringify(['scope', baseline, next, grants, connection.grants, plan.affected, taskRevision, fullAgent, fullFolder]))
    if (input.revision) {
      if (revision !== input.revision) refuse('changed')
      if (moving) {
        // Move the managed worker under the new ceiling before retiring out-of-scope grants.
        db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify(next),id)
        issueManaged(db,id,fullAgent!,next.folders[0]!,'full',time,true)
        planCeiling(db,id,next).commit()
      } else {
        plan.commit()
        if (fullAgent && !managed) issueManaged(db,id,fullAgent,next.folders[0]!,'full',time,false)
        if (!full && managed) db.prepare("UPDATE grants SET ended=1, reason='ended by owner' WHERE connection=? AND agent=?")
          .run(id,managed.agent)
      }
      return { status:'ok', applied:true, fullAgent, fullFolder }
    }
    const agents = new Set(plan.affected.map(item => item.agent))
    if (managed && !full) agents.add(managed.agent)
    if (moving) agents.delete(moving.agent)
    // The inventory and grants above share this transaction and the same rowid ordering.
    const affected = connection.grants.filter((_, i) => agents.has(String(grants[i]!.agent)))
    const names = new Set(affected.map(g => g.agent))
    if (moving) names.add(moving.agent)
    // A masked task cannot be attributed to an individual masked grant.
    const known = available && !(names.has('—') && tasks.some(task => task.agent === '—'))
    return { status:'ok', revision, write, commands, folders:paths, fullAgent, fullFolder, moving, affected, available:known,
      tasks:known ? tasks.filter(task => names.has(task.agent)) : [],
      added:paths.filter(path => !folders.includes(path)), removed:folders.filter(path => !paths.includes(path)) }
  }
  const revision = hash(JSON.stringify(['revoke', row, summary.policy, grants, connection.grants, taskRevision]))
  if (!input.revision) return { ...summary, revision }
  if (revision !== input.revision) refuse('changed')
  revokeConnection(db, id)
  return { status:'ok', applied:true }
}

function plan(db: DatabaseSync, input: Input, now: () => number, deleted: Deleted) {
  const time = now()
  if (input.action === 'details' || input.action === 'revoke' || input.action === 'delete' || input.action === 'scope' ||
      input.action === 'relabel')
    return details(db, input, time, deleted)
  const router = routerStatus(db, time)
  const live = !!router?.live
  const paused = stopped(db)
  const pin = db.prepare('SELECT origin FROM issuer WHERE id=1').get()?.origin
  const deadline = Number(db.prepare("SELECT value FROM numbers WHERE name='enroll_until'").get()?.value ?? 0)
  const until = deadline > time ? deadline : null
  const pending = until ? db.prepare(`SELECT attempt_hash,display_hash,client,redirect,created,expires,name
    FROM attempts JOIN clients ON client=clients.id WHERE status='pending' AND expires>? ORDER BY created`).all(time) : []
  const items = pending.map(row => {
    const redirect = new URL(String(row.redirect))
    return { key:hash(JSON.stringify(row)), client:display(String(row.name)), host:redirect.host,
      created:Number(row.created), expires:Math.min(Number(row.expires), until!) }
  })
  const epoch = [router?.boot, live, paused, pin, until]
  function review(values: unknown, summary: object, commit: () => void | { connection: string }) {
    const revision = hash(JSON.stringify([epoch, values]))
    if (!('revision' in input) || !input.revision) return { status:'ok', revision, ...summary }
    if (revision !== input.revision || (until && now() >= until)) refuse('stale')
    return { status:'ok', applied:true, ...commit() }
  }

  if (input.action === 'close') {
    if (!until) refuse('stale')
    return review(items, { count:items.length }, () => enrollment(db))
  }
  if (input.action === 'deny') {
    const match = items.findIndex(row => row.key === input.key)
    if (match < 0) refuse('stale')
    const target = items[match]!
    return review(target, { target }, () => {
      if (!db.prepare("UPDATE attempts SET status='denied' WHERE attempt_hash=? AND status='pending' AND expires>?")
        .run(pending[match]!.attempt_hash!, now()).changes) refuse('stale')
    })
  }

  let current
  try { current = settings() }
  catch {
    // The owner must still be able to deny or close an existing window after a settings error.
    if (input.action === 'inspect' && until) {
      return { status:'ok', live, paused, ready:false, until, items, invalid:true }
    }
    return refuse('config')
  }
  const { publicUrl, port } = current
  const ready = live && !paused && !!publicUrl && pin === publicUrl
  if (input.action === 'inspect') {
    return { status:'ok', live, paused, ready, port, until, items,
      pinned:!!pin, configured:!!publicUrl && (!pin || pin === publicUrl),
      endpoint:publicUrl && (!pin || pin === publicUrl) ? publicUrl + '/mcp' : undefined }
  }
  if (input.action === 'address') {
    if (live || until) refuse('running')
    const address = input.address.trim().replace(/\/$/, '')
    const url = URL.parse(address)
    if (!url || url.protocol !== 'https:' || url.origin !== address) refuse('address')
    if (pin && pin !== address) refuse('pinned')
    return review([input.action, address, current.original], { address, port }, () => saveSettings(current, { publicUrl:address }))
  }
  if (input.action === 'port') {
    // Also refused while a supervisor or router of this home is starting or restarting: it would pick up the new port
    // without the owner having moved the external forwarding first.
    const busy = () => { try { return running(homePath()) } catch { return true } }
    if (live || until || busy()) refuse('running')
    const next = input.port
    if (next < 1024) refuse('port')
    if (next === reservedPort) refuse('reserved')
    if (next === port) refuse('unchanged')
    // The public address is reported as it is and never changed here, also when it is pinned.
    const shown = publicUrl && (!pin || pin === publicUrl) ? publicUrl : undefined
    return review([input.action, next, current.original], { previous:port, port:next, address:shown, pinned:!!pin }, () => {
      if (busy()) refuse('running')
      saveSettings(current, { port:next })
    })
  }
  if (!ready) refuse('unavailable')
  if (input.action === 'open') {
    if (until) refuse('stale')
    return review([input.action, publicUrl], { minutes:5 }, () => enrollment(db, now() + 300_000))
  }
  if (!until) refuse('stale')
  const code = hash(input.code.toUpperCase())
  const index = pending.findIndex(row => row.display_hash === code)
  if (index < 0) refuse('code')
  const target = items[index]!
  const { label, write, commands } = input
  if (!current.redirectHosts.includes(target.host)) refuse('redirect')
  if (commands === 'all' && !write) refuse('write')
  if (db.prepare('SELECT 1 FROM connections WHERE (label=? OR id=?) AND NOT revoked').get(label,label)) refuse('duplicate')
  // Full access always names its folder. A preset without folders gets a new dedicated workspace instead.
  if (input.fullAccess && !input.folders.length) refuse('invalid')
  const ceiling = { folders:scopeFolders(db, input.folders), write, commands, programs:[] }
  const fullAgent = input.fullAccess ? 'main' : null
  if (fullAgent && (!write || commands!=='all')) refuse('invalid')
  if (input.preset && (input.fullAccess!==undefined || write || commands!=='none')) refuse('invalid')
  let workspace: ReturnType<typeof proposeWorkspace> | undefined
  if (input.preset && !input.folders.length) {
    try { workspace = proposeWorkspace(label, target.key) } catch { refuse('folder') }
  }
  const proposed = workspace ? pairingWorkspace(db,input.preset!,workspace.path,target.key) : undefined
  const selected = input.preset && !workspace ? pairingPolicy(db,input.preset,input.folders,target.key) : undefined
  const policy = proposed ? describePolicy({...proposed, projects:[{path:workspace!.path,dev:'',ino:'',trusted:false}]})
    : describePolicy(selected)
  const drives = (proposed ?? selected)?.drives.map(d=>d.path) ?? []
  const folders = workspace ? [workspace.path] : ceiling.folders.map(folder => folder.path)
  return review([input.action, target, label, ceiling, items, fullAgent, selected, ...(workspace ? [workspace, proposed] : [])], {
    fullAgent, policy, drives, autoWorkspace:!!workspace,
    target, label, folders, write, commands, others:items.length - 1,
  }, () => {
    const applied = now()
    if (applied >= target.expires) refuse('stale')
    let undo: (() => void) | undefined
    try {
      let saved = selected, approved: typeof ceiling = ceiling
      if (workspace) {
        // Created only now, after the review and every approval check, and validated like any other folder.
        try { undo = createWorkspace(workspace) } catch { refuse('folder') }
        const [folder] = scopeFolders(db, [workspace.path])
        if (folder!.path !== workspace.path) refuse('folder')
        saved = pairingWorkspacePolicy(db, proposed!)
        const [project] = saved.projects
        if (project!.dev !== folder!.dev || project!.ino !== folder!.ino) refuse('folder')
        approved = { ...ceiling, folders:[folder!] }
      }
      const id = approveConnection(db, code, label, approved, applied)
      if (fullAgent) issueManaged(db,id,fullAgent,approved.folders[0]!,'full',applied,false)
      if (saved) savePolicy(db,id,{...saved,epoch:randomUUID()})
      return { connection:hash(id).slice(0, 12), fullAgent, policy:describePolicy(saved), drives,
        folders:approved.folders.map(folder => folder.path), autoWorkspace:!!workspace }
    } catch (error) {
      undo?.()
      throw error
    }
  })
}

export function manageConnection(step: string, data: unknown, now = Date.now) {
  try {
    if (data && typeof data==='object' && 'action' in data && data.action==='guidance')
      return manageGuidance(step,data,now)
    if (data && typeof data==='object' && 'action' in data &&
        ['policy','approvals','decide'].includes(String(data.action))) return managePolicy(step,data,now)
    if (data && typeof data==='object' && 'action' in data &&
        (data.action==='trust' || data.action==='guide' || data.action==='preferences'))
      return managePreferences(step,data,now)
    const input = request.parse(data)
    const apply = step === 'apply'
    if (input.action === 'inspect' || input.action === 'details' ? step !== 'inspect' :
        (!apply && step !== 'preview') || apply !== !!input.revision) refuse('invalid')
    const deleted: Deleted = {}
    const result = withManagement(apply, 'unavailable', db => plan(db, input, now, deleted))
    if (deleted.id === undefined) return result
    // Only after the deletion has committed. The rows are gone whatever the file cleanup reports.
    let complete = false
    try { complete = drainCleanup(deleted.id) === true } catch {}
    return { status:'ok', applied:true, cleanupPending:!complete }
  } catch (e) {
    return { status:e instanceof Refused ? e.message : 'invalid' }
  }
}

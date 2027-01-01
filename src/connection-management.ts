import './register-work.ts'
import { Refused, refuse, withManagement } from './management-state.ts'
// Local operator only. The owner compares a request's number by eye; a decision names the request by its full ID.
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { syncCustom } from './core/sync-store.ts'
import { harnessEnabled } from './core/connection-guide.ts'
import { managePolicy, pairingPolicy, pairingWorkspace, pairingWorkspacePolicy } from './policy-management.ts'
import { createWorkspace, proposeWorkspace } from './default-workspace.ts'
import { manageGuidance } from './guidance-management.ts'
import { describePolicy, policySummary, readPolicy, savePolicy } from './core/policy-store.ts'
import { managePreferences } from './connection-preferences.ts'
import { isHostVerifier, issueManaged, managedAgents } from './core/grant-life.ts'
import { finishMove, startMove, undoMove } from './address-move.ts'
import { approveConnection, planCeiling, planRelabel, reconnect, revokeConnection } from './core/owner-access.ts'
import { ceilingFolder, grantRows, renewalBlock, unusableProjects } from './grants.ts'
import { clientName, display, inventoryRows } from './inventory.ts'
import { running } from './marks.ts'
import { ownerCode } from './core/owner-error.ts'
import { config, configText, configValues, displayNumber, enrollment, hash, homePath, httpsOrigin, openMove, otherIssuer, pinned, refusedAt, requestId, routerStatus, saveConfig, stopped, type Ceiling } from './state.ts'
import { connectionTasks } from './task-monitor.ts'
import { isCatalogProgram } from './worker/catalog-program.ts'
import { drainCleanup } from './connection-cleanup.ts'
import { deleteConnection, deletionState } from './core/delete-connection.ts'
import { hasTunnel, isTunnel, setTunnelKey, tunnelClient, tunnelState } from './core/tunnel.ts'
import { protect } from './worker/mcp-http.ts'
import { formerPort } from './tailscale.ts'

const token = z.string().regex(/^[\w-]{43}$/)
const connectionKey = z.string().regex(/^[\w-]{12}$/)
const requestKey = z.string().regex(/^[0-9a-f]{64}$/)
// Every change names the state its page showed: the revision of what was reviewed, or, where one press reviews and applies, before, baseline
// or kept. Once that is another, nothing is applied. So a press whose answer was lost can be repeated.
const change = { revision: token.optional() }
const connectionLabel = z.string().refine(name => display(name) === name && name !== '—')
// One line, kept here only: it may name an account, so it is in no inventory, log or answer to a client.
const memoText = z.string().max(200).transform(text => text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()).pipe(z.string().max(60))
const folderList = z.array(z.string().regex(/^[a-z]:[\\/][^:\x00-\x1f]*$/i))
const tunnelId = z.string().regex(/^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/)
// Sent only to be stored. An admin key could manage every tunnel of the organization, so none is taken.
const runtimeKey = z.string().regex(/^sk-(?!admin-)[\w-]{16,500}$/)
const limits = { fullAccess:z.boolean().optional(), write:z.boolean(), commands:z.enum(['none','named','all']) }
const access = { label:connectionLabel, memo:memoText.optional(), preset:z.enum(['full','auto','read']).optional(), folders:folderList, ...limits }
const request = z.discriminatedUnion('action', [
  // name: what the new connection should be called, if that is free.
  z.strictObject({ action:z.literal('inspect'), name:z.string().optional() }),
  z.strictObject({ action:z.literal('details'), key:connectionKey }),
  z.strictObject({ ...change, action:z.literal('revoke'), key:connectionKey }),
  z.strictObject({ ...change, action:z.literal('delete'), key:connectionKey }),
  z.strictObject({ ...change, ...limits, action:z.literal('scope'), key:connectionKey, baseline:token, folders:folderList }),
  z.strictObject({ ...change, action:z.literal('relabel'), key:connectionKey, baseline:token, label:connectionLabel }),
  // before: the memo the page showed.
  z.strictObject({ ...change, action:z.literal('memo'), key:connectionKey, before:memoText, memo:memoText }),
  // With connections it moves them. The sign-ins of the address before come back with undo, until finish deletes them.
  // before: null where the page showed no address, as the first one is saved without a review.
  z.strictObject({ ...change, action:z.literal('address'), address:z.string().min(1).max(2048), before:z.null().optional() }),
  z.strictObject({ ...change, action:z.literal('undo') }),
  z.strictObject({ ...change, action:z.literal('finish') }),
  // The MCP server's local listening port. Range and reserved ports are refused with their own statuses below.
  z.strictObject({ ...change, action:z.literal('port'), port:z.int().min(1).max(65535) }),
  z.strictObject({ ...change, action:z.literal('open') }),
  z.strictObject({ ...change, action:z.literal('close') }),
  z.strictObject({ ...change, action:z.literal('deny'), key:requestKey }),
  // Gives a request to a connection the owner picked. kept: the state of that connection the page showed.
  z.strictObject({ ...change, action:z.literal('reconnect'), key:requestKey, connection:connectionKey, kept:token }),
  z.strictObject({ ...change, ...access, action:z.literal('approve'), key:requestKey }),
  // A connection through an OpenAI Secure MCP Tunnel, and another key for it. The key comes with the apply step alone.
  z.strictObject({ ...change, ...access, action:z.literal('tunnel'), tunnel:tunnelId, secret:runtimeKey.optional() }),
  z.strictObject({ ...change, action:z.literal('tunnelKey'), key:connectionKey, baseline:token, secret:runtimeKey.optional() }),
])
type Input = z.infer<typeof request>
type Access = Pick<Extract<Input, { action:'approve' }>, keyof typeof access>

function settings() {
  const path = join(homePath(), 'config.json')
  const file = lstatSync(path, { throwIfNoEntry:false })
  if (file && !file.isFile()) refuse('config')
  try { return { path, original:configText(path), ...config(undefined, false) } }
  catch (error) { return refuse(ownerCode(error) === 'config_locked' ? 'locked' : 'config') }
}

// The local web manager reserves this port and falls back if it is busy.
export const reservedPort = 24025

// Changes only the named keys. Unknown values, the public address and anything else in the file stay as they are.
function saveSettings(db: DatabaseSync, { path, original }: ReturnType<typeof settings>, change: { publicUrl: string | undefined } | { port: number }) {
  if (!saveConfig(path, original, { ...configValues(original), ...change }, db)) refuse('stale')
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

// Fixed codes only: a stored reason never reaches the page as it is.
const reasons: Record<string, string> = {
  'ended by owner':'owner', 'expired':'expired', 'outside ceiling':'ceiling', 'connection revoked':'revoked',
  'named program changed':'program', 'unverified named program':'program', 'protected or unavailable folder':'folder',
}

const labelTaken = (db: DatabaseSync, label: string) =>
  !!db.prepare('SELECT 1 FROM connections WHERE (label=? OR id=?) AND NOT revoked').get(label, label)
function freeName(db: DatabaseSync, wanted = '') {
  if (/^[\w-]{1,40}$/.test(wanted) && display(wanted) === wanted && !labelTaken(db, wanted)) return wanted
  for (let number = 1; ; number++) if (!labelTaken(db, 'dot' + number)) return 'dot' + number
}
// The names in the window's list, the same ones as in Madang's. Any other name is typed there.
function freeNames(db: DatabaseSync) {
  const taken = new Set(db.prepare('SELECT label FROM connections WHERE NOT revoked').all().map(row => row.label))
  return Array.from({ length:99 }, (_, i) => 'dot' + (i + 1)).filter(name => !taken.has(name))
}

// The access chosen last, offered again for the next connection. Kept as an index in the table of small values.
const accesses = ['full', 'auto', 'read', 'manual'] as const
const lastAccess = (db: DatabaseSync) =>
  accesses[Number(db.prepare("SELECT value FROM numbers WHERE name='last_access'").get()?.value ?? 0)] ?? 'full'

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
      renewable:grant.status === 'expired' ? !renewalBlock(db, grantRows(db, id, String(row.agent))[0]!, resolve(import.meta.dirname, '..')) : undefined,
      running:available && !masked ? tasks.filter(task => task.agent === grant.agent).length : null }
  })
}

function connectionId(db: DatabaseSync, key: string) {
  const matches = db.prepare('SELECT id FROM connections').all().filter(row => hash(String(row.id)).slice(0, 12) === key)
  if (matches.length !== 1) refuse('changed')
  return String(matches[0]!.id)
}

// Whether a client can still use the connection, with an access token or by renewing it. A tunnel needs no sign-in.
const signedIn = `(${isTunnel} OR EXISTS (SELECT 1 FROM tokens WHERE connection=connections.id AND kind IN ('access','refresh') AND expires>?))`
const isSignedIn = (db: DatabaseSync, id: string, time: number) =>
  !!db.prepare('SELECT 1 FROM connections WHERE id=? AND ' + signedIn).get(id, time)
const signedOutNames = (db: DatabaseSync, time: number) =>
  db.prepare(`SELECT label FROM connections WHERE activated AND NOT revoked AND NOT ${isHostVerifier('connections.id')} AND NOT ${signedIn} ORDER BY rowid`)
    .all(time).map(row => display(String(row.label)))

// What stays when a connection signs in again: its definition, policy and grants. journal only says that work records
// exist, which an agent that is working changes by itself.
const keptState = (db: DatabaseSync, id: string) => hash(JSON.stringify([db.prepare('SELECT * FROM connections WHERE id=?').get(id),
  readPolicy(db, id), db.prepare('SELECT * FROM grants WHERE connection=? ORDER BY rowid').all(id)], (key, value) => key === 'journal' ? undefined : value))

// null for a connection with a sign-in. The state is what the server last saw, so only a running one has it.
const tunnelOf = (db: DatabaseSync, row: Record<string, unknown>, live: boolean) => String(row.client).startsWith(tunnelClient('')) ?
  { id:String(row.client).slice(tunnelClient('').length), state:live ? tunnelState(db, String(row.id)) : 'off' } : null

// The raw ID of a connection deleted in this transaction, for file cleanup after the commit. Never part of a reply.
type Deleted = { id?: string }

function details(db: DatabaseSync, input: Extract<Input, { action:'details' | 'revoke' | 'delete' | 'scope' | 'relabel' | 'memo' | 'tunnelKey' }>,
                 time: number, deleted: Deleted, secret?: string) {
  const id = connectionId(db, input.key)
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
  if (input.action === 'memo') {
    if (input.before !== String(row.memo ?? '')) refuse('changed')
    const revision = hash(JSON.stringify(['memo', id, row.memo, input.memo]))
    if (!input.revision) return { status:'ok', revision }
    if (revision !== input.revision) refuse('changed')
    db.prepare('UPDATE connections SET memo=? WHERE id=?').run(input.memo || null, id)
    return { status:'ok', applied:true }
  }
  if (input.action === 'tunnelKey') {
    if (row.revoked || !tunnelOf(db, row, false) || baseline !== input.baseline) refuse('changed')
    const revision = hash(JSON.stringify(['tunnelKey', baseline]))
    if (!input.revision) return { status:'ok', revision }
    if (revision !== input.revision) refuse('changed')
    setTunnelKey(db, id, secret!)
    return { status:'ok', applied:true }
  }
  const connection = inventoryRows(db, time, id)[0]!
  const ceiling: Ceiling = JSON.parse(String(row.ceiling))
  const folders = ceiling.folders.map(folder => folder.path)
  const { available, tasks, revision: taskRevision } = connectionTasks(db, input.key, time)
  const summary = { status:'ok', connection, ...policySummary(db,id,time), fullAgent:managed?.agent ?? null, client:clientName(String(row.name)), folders, available, tasks }
  if (input.action === 'details') {
    const grants=grantDetails(db,id,ceiling,connection,available,tasks)
    const paused=summary.policy ? grants.filter(g=>g.status==='blocked' && !g.reason && g.expires>time).map(g=>g.agent) : []
    return {...summary,memo:String(row.memo ?? ''),baseline,signedIn:isSignedIn(db,id,time),tunnel:tunnelOf(db,row,!!routerStatus(db,time)?.live),kept:keptState(db,id),grants,paused,syncCustom:syncCustom(db,id),harness:harnessEnabled(db,id),unusable:unusableProjects(db,id)}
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

function plan(db: DatabaseSync, input: Input, now: () => number, deleted: Deleted, secret?: string) {
  const time = now()
  if (input.action === 'details' || input.action === 'revoke' || input.action === 'delete' || input.action === 'scope' ||
      input.action === 'relabel' || input.action === 'memo' || input.action === 'tunnelKey')
    return details(db, input, time, deleted, secret)
  const router = routerStatus(db, time)
  const live = !!router?.live
  const paused = stopped(db)
  const pin = pinned(db), move = openMove(db)
  const deadline = Number(db.prepare("SELECT value FROM numbers WHERE name='enroll_until'").get()?.value ?? 0)
  const until = deadline > time ? deadline : null
  const pending = until ? db.prepare(`SELECT attempt_hash,redirect,created,expires,name
    FROM attempts JOIN clients ON client=clients.id WHERE status='pending' AND expires>? ORDER BY created`).all(time) : []
  const items = pending.map(row => {
    const redirect = new URL(String(row.redirect))
    const attempt = String(row.attempt_hash)
    return { key:requestId(attempt), number:displayNumber(attempt), client:clientName(String(row.name)), host:redirect.host,
      created:Number(row.created), expires:Math.min(Number(row.expires), until!) }
  })
  const epoch = [router?.boot, live, paused, pin, move, until]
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
  catch (error) {
    // The owner must still be able to deny or close an existing window after a settings error.
    if (input.action === 'inspect' && until) {
      return { status:'ok', live, paused, ready:false, until, items, invalid:true, locked:(error as Error).message === 'locked' }
    }
    throw error
  }
  const { publicUrl, port } = current
  const ready = live && !paused && !!publicUrl && pin === publicUrl
  const shown = publicUrl && !otherIssuer(db, publicUrl) ? publicUrl : undefined
  if (input.action === 'inspect') {
    const refused = until ? undefined : refusedAt(db)
    return { status:'ok', live, paused, ready, port, until, items, refused:refused && time - refused < 600_000 ? refused : null, name:freeName(db, input.name), names:freeNames(db), access:lastAccess(db), tunnels:hasTunnel(db),
      pinned:!!pin, fixed:otherIssuer(db), configured:!!shown, endpoint:shown && shown + '/mcp',
      move:move ? { ...move, waiting:signedOutNames(db, time) } : null }
  }
  // Also refused while a supervisor or router of this home is starting or restarting: it would pick up the change on its own.
  const busy = () => { try { return running(homePath()) } catch { return true } }
  if (input.action === 'address') {
    if (live || until || busy()) refuse('running')
    if (input.before === null && publicUrl) refuse('stale')
    const address = httpsOrigin(input.address) ?? refuse('address')
    const moves = otherIssuer(db, address)
    if (moves && move) refuse('moving')
    const connections = moves ? db.prepare(`SELECT label FROM connections WHERE NOT revoked AND NOT ${isHostVerifier('connections.id')} AND NOT ${isTunnel} ORDER BY rowid`)
      .all().map(row => display(String(row.label))) : []
    return review([input.action, address, current.original, connections], { address, port, ...(moves && { previous:pin, connections }) }, () => {
      if (busy()) refuse('running')
      if (moves) startMove(db, address)
      saveSettings(db, current, { publicUrl:address })
    })
  }
  if (input.action === 'undo' || input.action === 'finish') {
    if (!move) return refuse('stale')
    const undo = input.action === 'undo'
    if (undo && (live || until || busy())) refuse('running')
    // Finishing keeps the new address, so that has to be the one in use.
    if (!undo && publicUrl !== move.next) refuse('pinned')
    return review([input.action, current.original], { ...move, waiting:signedOutNames(db, time) }, () => {
      if (!undo) return finishMove(db)
      if (busy()) refuse('running')
      // A home used only on this PC before (start --local) goes back to having no public address.
      const previous = undoMove(db)
      saveSettings(db, current, { publicUrl:previous.startsWith('https:') ? previous : undefined })
    })
  }
  if (input.action === 'port') {
    if (live || until || busy()) refuse('running')
    const next = input.port
    if (next < 1024) refuse('port')
    if (next === reservedPort) refuse('reserved')
    if (next === port) refuse('unchanged')
    // The public address is reported as it is and never changed here, also when it is pinned.
    return review([input.action, next, current.original], { previous:port, port:next, address:shown, pinned:!!pin }, () => {
      if (busy()) refuse('running')
      // The Funnel entry stays on the port before until the owner renews it, and is still Ilson's.
      if (publicUrl && new URL(publicUrl).hostname.endsWith('.ts.net')) db.prepare('INSERT OR IGNORE INTO numbers VALUES (?,?)').run(formerPort, port)
      saveSettings(db, current, { port:next })
    })
  }
  if (input.action === 'tunnel') {
    const client = tunnelClient(input.tunnel)
    if (db.prepare('SELECT 1 FROM connections WHERE client=? AND NOT revoked').get(client)) refuse('tunnelTaken')
    return admit(input, hash(client), [], {}, () => {}, ceiling => {
      const id = randomUUID()
      db.prepare("INSERT OR IGNORE INTO clients (id,name,redirects,method) VALUES (?,'ChatGPT','[]','tunnel')").run(client)
      db.prepare('INSERT INTO connections (id,client,label,ceiling,activated,tunnel_key) VALUES (?,?,?,?,1,?)')
        .run(id, client, input.label, JSON.stringify(ceiling), secret!)
      return id
    })
  }
  if (!ready) refuse('unavailable')
  if (input.action === 'open') {
    // In its last minute an open window gets the full time again, and the requests that wait keep waiting.
    if (until && until - time > 60_000) refuse('stale')
    return review([input.action, publicUrl], { minutes:5 }, () => {
      if (until) db.prepare("UPDATE numbers SET value=? WHERE name='enroll_until'").run(now() + 300_000)
      else enrollment(db, now() + 300_000)
    })
  }
  if (!until) refuse('stale')
  const target = items.find(row => row.key === input.key)
  if (!target) refuse('request')
  if (!current.redirectHosts.includes(target.host)) refuse('redirect')
  if (input.action === 'reconnect') {
    const id = connectionId(db, input.connection)
    const row = db.prepare(`SELECT activated,revoked,${isHostVerifier('connections.id')} OR ${isTunnel} AS other FROM connections WHERE id=?`).get(id)!
    if (!row.activated || row.revoked || row.other || keptState(db, id) !== input.kept) refuse('changed')
    return review([input.action, target, id, input.kept], { target }, () => {
      const applied = now()
      if (applied >= target.expires) refuse('stale')
      reconnect(db, target.key, id, applied)
    })
  }
  return admit(input, target.key, target, { target }, applied => { if (applied >= target.expires) refuse('stale') },
    (ceiling, applied) => approveConnection(db, target.key, input.label, ceiling, applied))

  // A new connection with the access the owner chose. seed: names the default work folder and agent; the same in review and apply.
  function admit(input: Access, seed: string, bound: unknown, shown: object, check: (applied: number) => void, create: (ceiling: Ceiling, applied: number) => string) {
    const { label, write, commands } = input
    if (commands === 'all' && !write) refuse('write')
    if (labelTaken(db, label)) refuse('duplicate')
    // Full access always names its folder. A preset without folders gets a new dedicated workspace instead.
    if (input.fullAccess && !input.folders.length) refuse('invalid')
    const ceiling = { folders:scopeFolders(db, input.folders), write, commands, programs:[] }
    const fullAgent = input.fullAccess ? 'main' : null
    if (fullAgent && (!write || commands!=='all')) refuse('invalid')
    if (input.preset && (input.fullAccess!==undefined || write || commands!=='none')) refuse('invalid')
    let workspace: ReturnType<typeof proposeWorkspace> | undefined
    if (input.preset && !input.folders.length) {
      try { workspace = proposeWorkspace(label, seed) } catch { refuse('folder') }
    }
    const proposed = workspace ? pairingWorkspace(db,input.preset!,workspace.path,seed) : undefined
    const selected = input.preset && !workspace ? pairingPolicy(db,input.preset,input.folders,seed) : undefined
    const policy = proposed ? describePolicy({...proposed, projects:[{path:workspace!.path,dev:'',ino:''}]})
      : describePolicy(selected)
    const drives = (proposed ?? selected)?.drives.map(d=>d.path) ?? []
    const folders = workspace ? [workspace.path] : ceiling.folders.map(folder => folder.path)
    return review(['admit', seed, bound, label, input.memo, ceiling, fullAgent, selected, ...(workspace ? [workspace, proposed] : [])], {
      fullAgent, policy, drives, autoWorkspace:!!workspace,
      ...shown, label, folders, write, commands,
    }, () => {
      const applied = now()
      check(applied)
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
        const id = create(approved, applied)
        if (input.memo) db.prepare('UPDATE connections SET memo=? WHERE id=?').run(input.memo, id)
        db.prepare("INSERT OR REPLACE INTO numbers VALUES ('last_access',?)")
          .run(accesses.indexOf(input.preset ?? (fullAgent ? 'full' : 'manual')))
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
}

// What only the manager's list shows, by connection key: the memo, whether a client is signed in, and the tunnel.
export const listDetails = (now = Date.now()) => withManagement(false, 'unavailable', db => {
  const live = !!routerStatus(db, now)?.live
  return new Map(db.prepare(`SELECT id,memo,client,${signedIn} AS signedIn FROM connections`).all(now)
    .map(row => [hash(String(row.id)).slice(0, 12), { memo:String(row.memo ?? ''), signedIn:!!row.signedIn, tunnel:tunnelOf(db, row, live) }]))
})

export function manageConnection(step: string, data: unknown, now = Date.now) {
  try {
    if (data && typeof data==='object' && 'action' in data && data.action==='guidance')
      return manageGuidance(step,data)
    if (data && typeof data==='object' && 'action' in data &&
        ['policy','approvals','decide'].includes(String(data.action))) return managePolicy(step,data,now)
    if (data && typeof data==='object' && 'action' in data &&
        (data.action==='trust' || data.action==='guide' || data.action==='preferences'))
      return managePreferences(step,data,now)
    const input = request.parse(data)
    const apply = step === 'apply'
    if (input.action === 'inspect' || input.action === 'details' ? step !== 'inspect' :
        (!apply && step !== 'preview') || apply !== !!input.revision) refuse('invalid')
    let secret: string | undefined
    if (input.action === 'tunnel' || input.action === 'tunnelKey') {
      if (apply !== !!input.secret) refuse('invalid')
      // Another program does it, so not while the database is locked.
      if (input.secret) try { secret = protect(input.secret) } catch { refuse('protect') }
    }
    const deleted: Deleted = {}
    const result = withManagement(apply, 'unavailable', db => plan(db, input, now, deleted, secret))
    if (deleted.id === undefined) return result
    // Only after the deletion has committed. The rows are gone whatever the file cleanup reports.
    let complete = false
    try { complete = drainCleanup(deleted.id) === true } catch {}
    return { status:'ok', applied:true, cleanupPending:!complete }
  } catch (e) {
    if (ownerCode(e) === 'database_unreadable' || ownerCode(e) === 'data_folder_denied') throw e
    return { status:e instanceof Refused ? e.message : ownerCode(e) === 'config_locked' ? 'locked' : 'invalid' }
  }
}

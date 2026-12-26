import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { join, parse, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { harnessEnabled } from './core/connection-guide.ts'
import { ceilingFolder } from './grants.ts'
import { display } from './inventory.ts'
import { Refused, refuse, withManagement } from './management-state.ts'
import { reviewApprovals } from './core/policy-approvals.ts'
import { describePolicy, policyInput, policySummary, readPolicy, resetPolicy, savePolicy } from './core/policy-store.ts'
import { hash, type Ceiling } from './state.ts'
import { connectionTasks } from './task-monitor.ts'

const key = z.string().regex(/^[\w-]{12}$/)
const token = z.string().regex(/^[\w-]{43}$/)
const lookup = z.strictObject({ action:z.literal('policy'), key })
const change = lookup.extend({ baseline:token, policy:policyInput.nullable(), revision:token.optional() })
const install = resolve(import.meta.dirname,'..')

function volumes() {
  const script = join(install,'src/worker/volume.js')
  const names = execFileSync(join(process.env.SystemRoot!,'System32/cscript.exe'),['//nologo',script,'list'],
    {windowsHide:true,timeout:5000,encoding:'utf8',stdio:['ignore','pipe','ignore']})
  return names.split(/\s+/).filter(letter=>/^[A-Z]$/.test(letter)).map(letter=>letter+':\\').sort()
}

// Only give a worker additional volumes if its mode can actually use them.
function resolveDrives(db:DatabaseSync,policy:z.infer<typeof policyInput>|null,letters:string[]) {
  return !policy || (policy.sandbox!=='danger-full-access' && policy.approval==='never') ? [] :
    letters.flatMap(path=>{
      try {
        const folder = ceilingFolder(db,path,install)
        return folder.path.toUpperCase()===path ? [folder] : []
      } catch { return [] }
    })
}

function resolveProject(db:DatabaseSync,path:string,letters:string[]) {
  if (!letters.includes(parse(resolve(path)).root.toUpperCase())) refuse('folder')
  try { return ceilingFolder(db,path,install) } catch { return refuse('folder') }
}

function resolveFolders(db:DatabaseSync,policy:z.infer<typeof policyInput>|null) {
  const letters = policy ? volumes() : []
  const seen = new Set<string>()
  const projects = policy?.projects.map(({path,trusted})=>{
    const folder=resolveProject(db,path,letters)
    const identity=folder.dev+'/'+folder.ino
    if (seen.has(identity)) refuse('duplicateFolder')
    seen.add(identity)
    return {...folder,trusted}
  }) ?? []
  return {projects,drives:resolveDrives(db,policy,letters)}
}

type Preset = 'read'|'auto'|'full'
function presetPolicy(preset:Preset, paths:string[]) {
  return policyInput.parse({
    projects:paths.map(path=>({path,trusted:false})),
    sandbox:preset==='full' ? 'danger-full-access' : preset==='auto' ? 'workspace-write' : 'read-only',
    approval:preset==='full' ? 'never' : 'on-request'
  })
}
const presetAgent = (requestKey:string) => 'policy-'+createHash('sha256').update(requestKey).digest('hex').slice(0,12)

export function pairingPolicy(db:DatabaseSync, preset:Preset, paths:string[], requestKey:string) {
  const policy=presetPolicy(preset,paths)
  return {...policy,...resolveFolders(db,policy),agent:presetAgent(requestKey)}
}

// A preset for a project folder that does not exist yet. The review binds this proposal, the drive snapshot and
// the identities of the drives. Nothing is created here. Use pairingWorkspacePolicy after the folder exists.
export function pairingWorkspace(db:DatabaseSync, preset:Preset, path:string, requestKey:string) {
  const policy=presetPolicy(preset,[path])
  const letters=volumes()
  if (!letters.includes(parse(resolve(path)).root.toUpperCase())) refuse('folder')
  return {...policy,drives:resolveDrives(db,policy,letters),letters,agent:presetAgent(requestKey)}
}

// The reviewed proposal with the created folder: same path checks as any project, pinned identity, untrusted.
export function pairingWorkspacePolicy(db:DatabaseSync, proposal:ReturnType<typeof pairingWorkspace>) {
  const {letters,projects:[project],...rest}=proposal
  const folder=resolveProject(db,project!.path,letters)
  if (folder.path!==project!.path) refuse('folder')
  return {...rest,projects:[{...folder,trusted:false}]}
}

function plan(db:DatabaseSync,step:string,data:unknown,time:number) {
  const input = z.object({key,action:z.string()}).parse(data)
  const rows = db.prepare('SELECT * FROM connections WHERE activated AND NOT revoked').all()
    .filter(r=>hash(String(r.id)).slice(0,12)===input.key)
  if (rows.length!==1) refuse('inactive')
  const row = rows[0]!
  const id = String(row.id)
  const previous = readPolicy(db,id)
  if (input.action==='approvals' || input.action==='decide') {
    if (!previous) refuse('inactive')
    return reviewApprovals(db,id,previous.epoch,step,data,time)
  }
  const grants = db.prepare('SELECT * FROM grants WHERE connection=? ORDER BY rowid').all(id)
  const paused = grants.filter(g=>!g.ended && Number(g.expires)>time).map(g=>display(String(g.agent)))
  const tasks = connectionTasks(db,input.key,time)
  const baseline = hash(JSON.stringify([row,previous,grants,paused,tasks.available,tasks.revision]))
  if (step==='inspect') {
    lookup.parse(data)
    const ceiling:Ceiling=JSON.parse(String(row.ceiling))
    return {status:'ok',baseline, ...policySummary(db,id,time), harness:harnessEnabled(db,id), folders:ceiling.folders.map(f=>f.path),paused,
      drives:previous?.drives.map(d=>d.path) ?? []}
  }
  const {policy,revision,baseline:expected} = change.parse(data)
  if ((step!=='preview' && step!=='apply') || !!revision!==(step==='apply')) refuse('invalid')
  if (expected!==baseline) refuse('changed')
  if (!previous && !policy) refuse('unchanged')
  const {projects,drives} = resolveFolders(db,policy)
  const agent = previous?.agent ?? 'policy-'+createHash('sha256').update(baseline).digest('hex').slice(0,12)
  if (grants.some(g=>g.agent===agent)) refuse('changed')
  const next = policy ? {...policy,projects,drives,agent} : undefined
  if (previous && next && previous.journal>=0 &&
      JSON.stringify([describePolicy(previous),previous.projects,previous.drives])===
      JSON.stringify([describePolicy(next),projects,drives])) refuse('unchanged')
  const check = hash(JSON.stringify(['policy',baseline,next]))
  if (!revision) return {status:'ok',revision:check,policy:describePolicy(next),paused,
    running:tasks.available ? tasks.tasks.length : null,drives:drives.map(d=>d.path)}
  if (revision!==check) refuse('changed')
  if (next) savePolicy(db,id,{...next,epoch:randomUUID()})
  else resetPolicy(db,id)
  return {status:'ok',applied:true}
}

// What waits for the owner on every connection with a policy: requests to allow and AGENTS.md files to read.
// Read only, for the manager's own screens. Expired requests are not counted, and stay until the queue is opened.
export function waitingForOwner(step:string,data:unknown,now:()=>number=Date.now):Record<string,any> {
  try {
    if (step!=='inspect') refuse('invalid')
    z.strictObject({action:z.literal('waiting')}).parse(data)
    return withManagement(false,'unavailable',db=>{
      const time=now()
      const items=db.prepare('SELECT id,label FROM connections WHERE activated AND NOT revoked ORDER BY rowid').all().flatMap(row=>{
        const id=String(row.id)
        const {pending:approvals,guidancePending:instructions}=policySummary(db,id,time)
        return approvals || instructions ? [{key:hash(id).slice(0,12),label:display(String(row.label)),approvals,instructions}] : []
      })
      return {status:'ok',items}
    })
  } catch (error) {
    return {status:error instanceof Refused ? error.message : error instanceof z.ZodError ? 'invalid' : 'unavailable'}
  }
}

export function managePolicy(step:string,data:unknown,now:()=>number=Date.now):Record<string,any> {
  try {
    if (!['inspect','preview','apply'].includes(step)) refuse('invalid')
    // Opening the queue also expires stale pending details.
    const queue = step==='inspect' && typeof data==='object' && data && 'action' in data && data.action==='approvals'
    return withManagement(step==='apply' || !!queue,'unavailable',db=>plan(db,step,data,now()))
  } catch (error) {
    return {status:error instanceof Refused ? error.message : error instanceof z.ZodError ? 'invalid' : 'unavailable'}
  }
}

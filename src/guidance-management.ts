import type { DatabaseSync } from 'node:sqlite'
import { basename, dirname, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { guidanceRows, observeGuidance } from './core/guidance-store.ts'
import { harnessEnabled } from './core/connection-guide.ts'
import { policyRoots } from './grants.ts'
import { Refused, refuse, withManagement } from './management-state.ts'
import { readPolicy, type StoredPolicy } from './core/policy-store.ts'
import { hash, transaction } from './state.ts'
import { load } from './worker/files.ts'
import { guidanceBase, guidanceBytes, guidanceCount } from './worker/guidance.ts'
import { identity, volumeRoot, walk } from './worker/paths.ts'
import { size, type Result } from './worker/protocol.ts'

type Roots = ReturnType<typeof policyRoots>
function readFile(policy:StoredPolicy, roots:Roots, path:string) {
  if (!roots || path.length>1024 || basename(path)!=='AGENTS.md' || volumeRoot(dirname(path))) return
  // A single exception to read outside the workspace must not grant persistent project access.
  const full=policy.sandbox==='danger-full-access' && policy.approval!=='always'
  const base=guidanceBase(full ? roots.map(r=>r.root) : policy.projects.map(p=>p.path),path)
  const box=roots.find(r=>r.root===base)
  if (!box || policy.projects.some(p=>p.trusted && p.path===dirname(path))) return
  try {
    const local=path.slice(base.endsWith(sep) ? base.length : base.length+1)
    const folder=walk(box,dirname(local))
    const file=walk(box,local)
    if (file.path!==path || !folder.stat.isDirectory()) return
    const {version,text}=load(file,guidanceBytes)
    if (text.trim()) return {text,digest:hash(JSON.stringify([path,identity(folder.stat),version]))}
  } catch { /* Missing, changed, unsafe, binary, or too large. */ }
}

const lookup=z.strictObject({action:z.literal('guidance'),key:z.string().regex(/^[\w-]{12}$/)})
const review=lookup.extend({id:z.uuid()})
const apply=review.extend({revision:z.string().length(43),decision:z.enum(['allow','ignore','forget'])})

export function manageGuidance(step:string,data:unknown,now=Date.now):Record<string,any> {
  try {
    if (!['inspect','preview','apply'].includes(step)) refuse('invalid')
    const change=step==='apply' ? apply.parse(data) : undefined
    const input=change ?? (step==='inspect' ? lookup.parse(data) : review.parse(data))
    return withManagement(step==='apply','unavailable',db=>{
      const ids=db.prepare('SELECT id FROM connections WHERE activated AND NOT revoked').all()
        .map(r=>String(r.id)).filter(id=>hash(id).slice(0,12)===input.key)
      const connection=ids[0]
      if (!connection || ids.length!==1) refuse('inactive')
      const policy=readPolicy(db,connection)
      if (!policy) refuse('inactive')
      const items=guidanceRows(db,connection)
      const harness=harnessEnabled(db,connection)
      // Folders whose AGENTS.md the policy sends without a review of each version.
      const automatic=policy.projects.filter(p=>p.trusted).map(p=>join(p.path,'AGENTS.md'))
      if (!('id' in input)) return {status:'ok',harness,automatic,items:items.map(({id,path,state,updated})=>({id,path,state,updated}))}
      const row=items.find(r=>r.id===input.id)
      if (!row) refuse('changed')
      const file=readFile(policy,policyRoots(db,policy),row.path)
      const revision=hash(JSON.stringify([connection,policy.epoch,row,file?.digest]))
      if (!change) return {status:'ok',harness,revision,path:row.path,text:file?.text??null,
        state:file && file.digest!==row.digest ? 'pending' : row.state}
      const {revision:expected,decision}=change
      if (expected!==revision) refuse('changed')
      if (decision==='forget') {
        db.prepare('DELETE FROM project_guidance WHERE connection=? AND id=?').run(connection,row.id)
      } else {
        if (!file) refuse('changed')
        db.prepare('UPDATE project_guidance SET state=?,digest=?,updated=? WHERE connection=? AND id=?')
          .run(decision,file.digest,now(),connection,row.id)
      }
      return {status:'ok',applied:true}
    })
  } catch (e) {
    return {status:e instanceof Refused ? e.message : e instanceof z.ZodError ? 'invalid' : 'unavailable'}
  }
}

// Append only to released results, never to QuickJS inputs, stored replies or logs. A notice is
// informational: a pending choice cannot block an otherwise permitted operation.
export function attachGuidance(db:DatabaseSync, connection:string, epoch:string, paths:string[],
                               body:Result, limit:number, time:number, scope:string|undefined,
                               delivered:Set<string>):Result {
  if (!paths.length) return body
  const policy=readPolicy(db,connection)
  if (policy?.epoch!==epoch) return body
  const roots=policyRoots(db,policy)
  const files=paths.slice(0,guidanceCount).map(path=>({path,file:readFile(policy,roots,path)}))
  if (!files.some(f=>f.file)) return body
  const seen:string[]=[]
  const result=transaction(db,()=>{
    if (readPolicy(db,connection)?.epoch!==epoch) return body
    const allowed:{key:string,entry:{source:string,text:string}}[]=[]
    const ignored:string[]=[]
    let pending=false
    const primary=policy.projects[0]!.path
    for (const {path,file} of files) {
      if (!file) continue
      const choice=observeGuidance(db,connection,path,file.digest,time)
      if (!choice) continue
      const source=guidanceBase([primary],path) ? relative(primary,path) : path
      if (choice.state==='ignore') { ignored.push(source); continue }
      if (choice.state==='pending') { pending=true; continue }
      const key=hash(JSON.stringify([connection,epoch,scope,choice.id,choice.updated,file.digest]))
      if (!scope || !delivered.has(key)) allowed.push({key,entry:{source,text:file.text}})
    }
    // Found files are listed for the owner in both modes, but a tools-only connection hears nothing about them.
    if (!harnessEnabled(db,connection)) return body
    const notices={...(pending && {projectGuidancePending:true}),...(ignored.length && {projectGuidanceIgnored:ignored})}
    if (size({...body,...notices})>limit) return body
    // The short notices first. Rules that no longer fit come with a later, smaller result.
    const guides:{source:string,text:string}[]=[]
    for (const {key,entry} of allowed) {
      if (size({...body,projectGuidance:[...guides,entry],...notices})>limit) continue
      guides.push(entry)
      if (scope) seen.push(key)
    }
    return pending || guides.length || ignored.length ? {...body,...(guides.length && {projectGuidance:guides}),...notices} : body
  })
  if (result!==body) for (const key of seen) {
    if (delivered.size>=1024) delivered.delete(delivered.values().next().value!)
    delivered.add(key)
  }
  return result
}

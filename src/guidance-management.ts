import type { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { basename, dirname, relative, sep } from 'node:path'
import { z } from 'zod'
import { guidanceRows, observeGuidance, sendGuidance } from './core/guidance-store.ts'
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
  if (!box) return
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
const one=lookup.extend({id:z.uuid()})
const choice=one.extend({send:z.boolean()})

function changedAt(path:string) {
  try { return Math.round(lstatSync(path).mtimeMs) } catch { return null }
}

// The owner's list: inspect the files, preview the text of one, apply whether it is sent. The choice is about a path and the
// opposite of what the list showed: when that is so already, the list has moved.
export function manageGuidance(step:string,data:unknown):Record<string,any> {
  try {
    if (!['inspect','preview','apply'].includes(step)) refuse('invalid')
    const change=step==='apply' ? choice.parse(data) : undefined
    const input=change ?? (step==='inspect' ? lookup.parse(data) : one.parse(data))
    return withManagement(step==='apply','unavailable',db=>{
      const ids=db.prepare('SELECT id FROM connections WHERE activated AND NOT revoked').all()
        .map(r=>String(r.id)).filter(id=>hash(id).slice(0,12)===input.key)
      const connection=ids[0]
      if (!connection || ids.length!==1) refuse('inactive')
      const policy=readPolicy(db,connection)
      if (!policy) refuse('inactive')
      const rows=guidanceRows(db,connection), roots=policyRoots(db,policy)
      // A file that is gone has nothing to send. One the owner switched off stays, so that it can be switched on again.
      if (!('id' in input)) return {status:'ok',harness:harnessEnabled(db,connection),items:rows.map(({id,path,send})=>
        ({id,path,send,changed:changedAt(path),readable:!!readFile(policy,roots,path)})).filter(x=>x.changed!==null || !x.send)}
      const row=rows.find(r=>r.id===input.id)
      if (!row) refuse('changed')
      if (!change) return {status:'ok',path:row.path,text:readFile(policy,roots,row.path)?.text??null}
      if (row.send===change.send) refuse('changed')
      sendGuidance(db,connection,row.id,change.send)
      return {status:'ok',applied:true}
    })
  } catch (e) {
    return {status:e instanceof Refused ? e.message : e instanceof z.ZodError ? 'invalid' : 'unavailable'}
  }
}

// Append only to released results, never to QuickJS inputs, stored replies or logs. Each version of a file goes along once
// per session, in harness mode only.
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
    const found:{key:string,entry:{source:string,text:string}}[]=[]
    const ignored:string[]=[]
    const primary=policy.projects[0]!.path
    for (const {path,file} of files) {
      if (!file) continue
      const source=guidanceBase([primary],path) ? relative(primary,path) : path
      const key=hash(JSON.stringify([connection,epoch,scope,file.digest]))
      if (!observeGuidance(db,connection,path,file.digest,time)) {
        ignored.push(source)
        // Told to ignore it: once the owner sends it again, the text goes along again.
        delivered.delete(key)
      } else if (!scope || !delivered.has(key)) found.push({key,entry:{source,text:file.text}})
    }
    // Found files are listed for the owner in both modes, but a tools-only connection hears nothing about them.
    if (!harnessEnabled(db,connection)) return body
    const notice=ignored.length ? {projectGuidanceIgnored:ignored} : {}
    if (size({...body,...notice})>limit) return body
    // The short notice first. Rules that no longer fit come with a later, smaller result.
    const guides:{source:string,text:string}[]=[]
    for (const {key,entry} of found) {
      if (size({...body,projectGuidance:[...guides,entry],...notice})>limit) continue
      guides.push(entry)
      if (scope) seen.push(key)
    }
    return guides.length || ignored.length ? {...body,...(guides.length && {projectGuidance:guides}),...notice} : body
  })
  if (result!==body) for (const key of seen) {
    if (delivered.size>=1024) delivered.delete(delivered.values().next().value!)
    delivered.add(key)
  }
  return result
}

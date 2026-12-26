import type { DatabaseSync } from 'node:sqlite'
import { sep } from 'node:path'
import { authorizeOnce } from './policy-approvals.ts'
import { readPolicy, type Policy, type StoredPolicy } from './policy-store.ts'
import { transaction } from '../state.ts'
import { parts, searchTarget } from '../worker/paths.ts'
import { fileReads } from '../worker/protocol.ts'

type Decision = 'approved' | 'denied' | 'pending'
type Reason = 'command' | 'outside' | 'readonly' | 'always'

// The worker additionally checks the selected root ID, every path component and exclusions.
// Don't fold directory case: NTFS can contain distinct case-sensitive directories.
function location(policy:StoredPolicy, value:string) {
  const path=value.replaceAll('/',sep)
  if (!/^[a-z]:\\/i.test(path)) {
    parts(path)
    return 'inside'
  }
  if (path.length>3) parts(path.slice(3).replace(/\\$/,''))
  const absolute=path[0]!.toUpperCase()+path.slice(1)
  for (const {path:root} of policy.projects) {
    const base=root[0]!.toUpperCase()+root.slice(1)
    if (absolute===base || absolute.startsWith(base.endsWith(sep) ? base : base+sep)) return 'inside'
  }
  return policy.drives.some(d=>d.path.toUpperCase()===absolute.slice(0,3)) ? 'outside' : 'blocked'
}

// Commands start without a question. Reading a skill is one of them.
export const runsFreely = (policy:Policy) => policy.sandbox==='danger-full-access' && policy.approval!=='always'

function classify(policy:StoredPolicy,tool:string,args:Record<string,unknown>):Reason|'allow'|'deny' {
  const full=policy.sandbox==='danger-full-access'
  if (tool==='pc_job') return args.cancel && policy.approval==='always' ? 'always' : 'allow'
  if (tool==='pc_exec') return runsFreely(policy) ? 'allow' : 'command'
  if (!(fileReads.has(tool) || tool==='pc_write' || tool==='pc_edit') || typeof args.path!=='string') return 'deny'
  let zone
  try {
    const path=tool==='pc_glob' || tool==='pc_grep' ? searchTarget(args.path) : args.path
    zone=location(policy,path)
  } catch { return 'deny' }
  if (zone==='blocked') return 'deny'
  if (zone==='outside' && (!full || policy.approval==='always')) return 'outside'
  if (tool==='pc_write' || tool==='pc_edit') {
    if (policy.sandbox==='read-only') return 'readonly'
    if (policy.approval==='always') return 'always'
  }
  return 'allow'
}

// A script itself runs in QuickJS. Each actual host call takes this same path as direct calls.
// Approval applies to one normalized request within this session, never to a program or a script generally.
export function decideOperation(db:DatabaseSync,id:string,agent:string,epoch:string,tool:string,
                                args:Record<string,unknown>,scope:string,time:number):Decision {
  return transaction(db,()=>{
    const policy=readPolicy(db,id)
    if (!policy || policy.agent!==agent || policy.epoch!==epoch) return 'denied'
    const reason=classify(policy,tool,args)
    if (reason==='allow') return 'approved'
    if (reason==='deny' || policy.approval==='never') return 'denied'
    return authorizeOnce(db,id,epoch,agent,tool,args,reason,scope,time)
  })
}

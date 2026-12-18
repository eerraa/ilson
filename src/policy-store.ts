import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { clearApprovals, pendingCount } from './policy-approvals.ts'
import { clearGuidance, pendingGuidance, supersedeGuidance } from './guidance-store.ts'

// An explicit opt-in, separate from legacy grants. Never interpret a broken policy as opting out.
const path = z.string().max(1024).regex(/^[a-z]:[\\/][^:\x00-\x1f]*$/i)
const identity = z.strictObject({ path, dev:z.string(), ino:z.string() })
const project = z.strictObject({ path, trusted:z.boolean() })
export const policyInput = z.strictObject({
  sandbox:z.enum(['read-only','workspace-write','danger-full-access']),
  approval:z.enum(['on-request','never','always']),
  projects:z.array(project).min(1).max(32),
})
const saved = policyInput.extend({
  projects:z.array(identity.extend({trusted:z.boolean()})).min(1).max(32),
  drives:z.array(identity).max(26),
  agent:z.string().regex(/^policy-[a-f0-9]{12}$/),
  epoch:z.string().uuid(),
})
export type Policy = z.infer<typeof saved>
export type StoredPolicy = Policy & { journal:number, edition:number }

function installed(db:DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='execution_policy'").get()
}

export function readPolicy(db:DatabaseSync, id:string):StoredPolicy | undefined {
  if (!installed(db)) return
  const row = db.prepare('SELECT settings,edition,journal FROM execution_policy WHERE connection=?').get(id)
  if (row) return { ...saved.parse(JSON.parse(String(row.settings))), edition:Number(row.edition), journal:Number(row.journal) }
}

export function describePolicy(policy?:Omit<Policy,'epoch'>) {
  if (!policy) return null
  const {agent,sandbox,approval,projects} = policy
  return {agent,sandbox,approval,projects:projects.map(({path,trusted})=>({path,trusted}))}
}

export function policySummary(db:DatabaseSync,id:string,time:number) {
  const policy = readPolicy(db,id)
  return {policy:describePolicy(policy), pending:policy ? pendingCount(db,id,policy.epoch,time) : 0,
    guidancePending:policy ? pendingGuidance(db,id) : 0}
}

export function resetPolicy(db:DatabaseSync,id:string) {
  clearGuidance(db,id)
  if (!installed(db)) return
  if (db.prepare('DELETE FROM execution_policy WHERE connection=?').run(id).changes)
    db.prepare("INSERT INTO numbers VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value=value+1").run('resume:'+id)
  clearApprovals(db,id)
}

export function savePolicy(db:DatabaseSync,id:string,policy:Policy) {
  db.exec('CREATE TABLE IF NOT EXISTS execution_policy (connection TEXT PRIMARY KEY REFERENCES connections, ' +
    'settings TEXT NOT NULL, edition INTEGER NOT NULL, journal INTEGER NOT NULL DEFAULT 0) STRICT')
  db.prepare('INSERT INTO execution_policy(connection,settings,edition) VALUES (?,?,1) ON CONFLICT(connection) ' +
    'DO UPDATE SET settings=excluded.settings, edition=edition+1, journal=0').run(id,JSON.stringify(saved.parse(policy)))
  supersedeGuidance(db,id,policy.projects.filter(p=>p.trusted).map(p=>p.path))
  clearApprovals(db,id)
}

export function policyJournal(db:DatabaseSync,id:string,epoch:string,state:1|-1) {
  return db.prepare('UPDATE execution_policy SET journal=? WHERE connection=? AND json_extract(settings,\'$.epoch\')=? AND (journal=0 OR ?=-1)')
    .run(state,id,epoch,state)
}

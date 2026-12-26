import type { DatabaseSync } from 'node:sqlite'
import { harnessEnabled, initializeGuide } from './core/connection-guide.ts'
import { policyRoots } from './grants.ts'
import { readPolicy, type StoredPolicy } from './core/policy-store.ts'
import { load } from './worker/files.ts'
import { guidanceBytes } from './worker/guidance.ts'
import { walk } from './worker/paths.ts'

// Only the owner-selected project roots participate. No parent search or automatic hooks.
// Do not execute configuration, chase links, send filenames or reveal a protected path on errors.
export function projectGuidance(db:DatabaseSync,id:string) {
  const policy=readPolicy(db,id)
  if (!policy?.projects.some(project=>project.trusted)) return ''
  const roots=policyRoots(db,policy)
  if (!roots) return ''
  const messages:string[]=[]
  let budget=guidanceBytes
  for (const [i,project] of policy.projects.entries()) {
    if (!project.trusted || !budget) continue
    const root=roots.find(r=>r.root===project.path)
    if (!root) continue
    try {
      const {text,data}=load(walk(root,'AGENTS.md'),budget)
      if (!text.trim()) continue
      budget-=data.length
      messages.push('Project '+(i+1)+(i===0?' (default)':'')+' AGENTS.md:\n'+text)
    } catch { /* absent, unsafe, oversized or not plain UTF-8 */ }
  }
  if (!messages.length || readPolicy(db,id)?.epoch!==policy.epoch) return ''
  return 'Apply each trusted project instruction only in its own project, subject to owner permissions.\n'+messages.join('\n\n')
}

// The instructions a client receives when it connects.
export function clientInstructions(db:DatabaseSync,id:string,policy?:StoredPolicy) {
  return [initializeGuide(db,id),policy && harnessEnabled(db,id) && projectGuidance(db,id)].filter(Boolean).join('\n\n') || undefined
}

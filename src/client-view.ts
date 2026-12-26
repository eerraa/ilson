// Local owner UI. What one connection's client is told: the exact text, built by the same functions as the real answers.
// Reading it changes nothing and starts no MCP server.
import { z } from 'zod'
import { codeNotes, connectionGuide, harnessEnabled } from './core/connection-guide.ts'
import { runsFreely } from './core/policy-gate.ts'
import { readPolicy } from './core/policy-store.ts'
import { getSync } from './core/sync-store.ts'
import { activeConnection, Refused, refuse, withManagement } from './management-state.ts'
import { clientInstructions } from './project-guidance.ts'

const lookup = z.strictObject({ action:z.literal('sent'), key:z.string().regex(/^[\w-]{12}$/) })

export async function clientView(step: string, data: unknown): Promise<Record<string, any>> {
  try {
    if (step !== 'inspect') refuse('invalid')
    const { key } = lookup.parse(data)
    const { sync, guide, policy, ...view } = withManagement(false, 'unavailable', db => {
      const id = String(activeConnection(db, key).id), policy = readPolicy(db, id)
      return { harness:harnessEnabled(db, id), instructions:clientInstructions(db, id, policy) ?? '', guide:connectionGuide(db, id),
        policy:!!policy, sync:policy && runsFreely(policy) ? getSync(db, id) : undefined }
    })
    const index = sync ? await (await import('./worker/sync-catalog.ts')).catalogIndex(sync) : ''
    return { status:'ok', ...view, policy, tool:codeNotes(guide, policy, index).trim() }
  } catch (e) {
    return { status:e instanceof Refused ? e.message : e instanceof z.ZodError ? 'invalid' : 'unavailable' }
  }
}

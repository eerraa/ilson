import type { DatabaseSync } from 'node:sqlite'
import { listedDigest, rememberListed } from '../core/listed-notes.ts'
import { hash, size } from '../worker/protocol.ts'

type Fields = Record<string, unknown>
const intro = 'The owner changed settings after your tool list was read. What follows replaces the policy, guide, MCP servers and skills ' +
  'named in the tool descriptions.'
const freshMs = 1000, workers = 1024

// One per router. Tells each worker once about notes newer than those in its client's tool list.
export function changedNotes(db: DatabaseSync, now: () => number, limit: number) {
  const told = new Map<string, string>()
  const recent = new Map<string, { at: number, text: string }>()
  return {
    listed(connection: string, text: string) {
      recent.delete(connection)
      rememberListed(db, connection, hash(text), now())
    },
    async attach(connection: string, scope: string | undefined, body: Fields, notes: () => Promise<string>): Promise<Fields> {
      const listed = scope && listedDigest(db, connection)
      if (!scope || !listed) return body
      // Many workers call at once, and reading every skill for each call would hold them all up.
      let current = recent.get(connection)
      if (!current || performance.now() - current.at > freshMs) recent.set(connection, current = { at: performance.now(), text: await notes() })
      const key = connection + '/' + scope, digest = hash(current.text)
      if ((told.get(key) ?? listed) === digest) return body
      const result = { ...body, settingsChanged: intro + '\n' + (current.text.trim() || 'No guide, MCP servers or skills are on.') }
      // It comes with a later, smaller result.
      if (size(result) > limit) return body
      told.delete(key)
      if (told.size >= workers) told.delete(told.keys().next().value!)
      told.set(key, digest)
      return result
    },
  }
}
export type ChangedNotes = ReturnType<typeof changedNotes>

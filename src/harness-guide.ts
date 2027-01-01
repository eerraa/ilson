// Local owner UI and CLI. The guide that connections using the harness receive: the built-in one or the owner's own text.
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { customGuide, guideLimit, harnessEnabled, safetyNote, setCustomGuide, workingGuide } from './core/connection-guide.ts'
import { Refused, refuse, withManagement } from './management-state.ts'
import { hash } from './state.ts'

// Null returns to the built-in guide. The baseline names the text the owner was looking at, so two open pages cannot
// overwrite each other unseen.
const change = z.strictObject({ text:z.string().nullable(), baseline:z.string().length(43) })

function clean(text: string) {
  const value = text.replace(/\r\n?/g, '\n').trim()
  if (!value) refuse('empty')
  if (value.length > guideLimit) refuse('too_long')
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) refuse('invalid')
  return value
}

function current(db: DatabaseSync) {
  const custom = customGuide(db)
  return { status:'ok', enabled:harnessEnabled(db), custom:custom !== undefined, text:custom ?? workingGuide,
    builtin:workingGuide, fixed:safetyNote, limit:guideLimit, baseline:hash(JSON.stringify(['guide', custom ?? null])) }
}

export function manageHarnessGuide(step: string, data: unknown = {}): Record<string, any> {
  try {
    if (step === 'inspect') {
      z.strictObject({}).parse(data)
      return withManagement(false, 'unavailable', current)
    }
    if (step !== 'apply') refuse('invalid')
    const { text, baseline } = change.parse(data)
    const value = text === null ? undefined : clean(text)
    return withManagement(true, 'unavailable', db => {
      if (current(db).baseline !== baseline) refuse('changed')
      // The built-in text saved as it is stays the built-in one, and so follows later versions.
      setCustomGuide(db, value === workingGuide ? undefined : value)
      return { ...current(db), applied:true }
    })
  } catch (e) {
    return { status:e instanceof Refused ? e.message : e instanceof z.ZodError ? 'invalid' : 'unavailable' }
  }
}

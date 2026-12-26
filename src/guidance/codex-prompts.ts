// Trusted Ilson package data only. Never resolve a fragment relative to a task.
import { lstatSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { efforts } from '../effort.ts'
import type { Guidance } from './model-guidance.ts'

const note = z.string().trim().min(1).max(8000).refine(text => !text.includes('\0'))
const notes = z.array(note).max(64)
const fragment = z.string().regex(/^[a-z0-9][a-z0-9.-]*\.md$/)
const level = z.enum(efforts)
const profile = z.strictObject({
  base: fragment, extra: notes,
  efforts: z.partialRecord(level, notes),
  persistence: z.strictObject({
    guide: fragment, budget: fragment,
    deadline: note.refine(s => s.split('{{ deadline }}').length === 2),
  }).optional(),
}).refine(p => Object.keys(p.efforts).length > 0 && ('persistent' in p.efforts) === !!p.persistence,
  'Declare the Persistent level and its instructions together')
const schema = z.strictObject({
  priority: notes.default([]), common: notes, efforts: z.record(level, notes),
  models: z.record(z.string().regex(/^gpt-[a-z0-9][a-z0-9.-]*$/), profile).refine(m => Object.keys(m).length > 0),
})

export function parseGuidance(raw: unknown, read: (name: string) => string): Guidance {
  const data = schema.parse(raw)
  const fragments: Record<string, string> = Object.create(null)
  for (const model of Object.values(data.models)) {
    const files = [model.base]
    if (model.persistence) files.push(model.persistence.guide, model.persistence.budget)
    for (const file of files) {
      if (Object.hasOwn(fragments, file)) continue
      const text = read(file).replaceAll('\r\n', '\n').trim()
      if (!text || text.includes('\0')) throw Error('Invalid guidance fragment: ' + file)
      fragments[file] = text
    }
  }
  return { ...data, fragments }
}

const root = new URL('./', import.meta.url)
function read(name: string) {
  const path = new URL(name, root)
  if (!lstatSync(root).isDirectory() || !lstatSync(path).isFile()) throw Error('Expected a regular file: ' + name)
  return readFileSync(path, 'utf8')
}
export default parseGuidance(JSON.parse(read('profiles.json')), read)

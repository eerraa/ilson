import catalog from './codex-prompts.ts'
import { composeGuidance, type GuidanceOptions } from './model-guidance.ts'

export const delivery = 'On the Ilson file bridge, include each public update in progress (up to 500 characters) beside its tool-call reply. Reserve the last message for the final result only.'

export function codexGuidance(model?: string, effort?: string, options: GuidanceOptions = {}): string {
  return composeGuidance(catalog, delivery, model, effort, options)
}

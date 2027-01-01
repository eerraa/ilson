// Read-only. Does not start Pi, connect to a model, or read a user's home.
import catalog from './guidance/codex-prompts.ts'
import { codexGuidance } from './guidance/codex-guidance.ts'
import { nodeCommand } from './home.ts'

const [command, model, effort, ...extra] = process.argv.slice(2)
const profiles = Object.entries(catalog.models)
if (command === 'list' && !model) {
  for (const [id, p] of profiles) console.log(id, p.base, Object.keys(p.efforts).join(', '))
} else if (command === 'check' && !model) {
  let checks = 0
  for (const [id, p] of profiles) for (const level of Object.keys(p.efforts)) {
    const text = codexGuidance(id, level)
    if (!text.trim() || text !== codexGuidance('openai/' + id, level))
      throw Error('Invalid guidance for ' + id + ' ' + level)
    checks++
  }
  console.log('OK', profiles.length, 'models,', checks, 'combinations')
} else if (command === 'show' && model && effort && !extra.length) {
  const id = model.replace(/^openai\//, '')
  if (!Object.hasOwn(catalog.models, id) || !Object.hasOwn(catalog.models[id]!.efforts, effort))
    throw Error('Unknown model or effort. Run list to see available combinations.')
  console.log(codexGuidance(id, effort))
} else {
  console.error(`Usage: ${nodeCommand()} src/guidance-cli.ts list | check | show <model> <effort>`)
  process.exitCode = 2
}

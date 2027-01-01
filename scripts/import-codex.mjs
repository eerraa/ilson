// Offline regeneration: node scripts/import-codex.mjs <openai/codex checkout>
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const [, , checkout] = process.argv
const revision = 'def35dcf1e9d26e96d542cbe87d9db15d088cb6b'
if (!checkout) throw Error('Provide the public Codex rust-v0.179.0 checkout')
const source = file => execFileSync('git', ['-C', checkout, 'show', revision + ':' + file],
  { encoding: 'utf8', maxBuffer: 32 << 20 })
const catalog = 'codex-rs/models-manager/models.json'
const modes = 'codex-rs/prompts/src/model_messages/multi_agent.rs'
const models = JSON.parse(source(catalog)).models
const rust = source(modes)
function mode(key) {
  return JSON.parse(rust.split('const ' + key + '_MULTI_AGENT_MODE_TEXT: &str = ')[1].split(';\n')[0])
}
const profiles = {}, templates = {}
for (const slug of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']) {
  const m = models.find(row => row.slug === slug)
  const template = slug.slice(4, 7)
  const t = m.model_messages
  assert.equal(t.instructions_variables, null)
  if (templates[template]) assert.equal(templates[template], t.instructions_template)
  templates[template] = t.instructions_template
  profiles[slug] = {
    template, default: m.default_reasoning_level, levels: m.supported_reasoning_levels,
    ultra: m.multi_agent_reasoning_effort,
    ...(t.persistent_instructions && {persistent: t.persistent_instructions, budget: t.persistent_turn_budget}),
  }
}
const data = { source: { repository: 'https://github.com/openai/codex', revision, catalog, modes },
  profiles, templates, delegation: { explicit: mode('EXPLICIT_REQUEST_ONLY'), proactive: mode('PROACTIVE') } }
const notice = source('NOTICE') + '\nThe model instructions and delegation text are extracted from ' +
  data.source.repository + ' at ' + revision + '. The Pi adaptation is separate.\n\n' + source('LICENSE')
const json = JSON.stringify(data, null, 2) + '\n'
writeFileSync(new URL('../src/guidance/upstream/codex.json', import.meta.url), json)
writeFileSync(new URL('../src/guidance/NOTICE.txt', import.meta.url), notice)

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { delivery } from '../../src/guidance/codex-guidance.ts'
import { parseGuidance } from '../../src/guidance/codex-prompts.ts'
import { composeGuidance } from '../../src/guidance/model-guidance.ts'

const read = (file: string) => readFileSync(new URL('../../src/guidance/' + file, import.meta.url), 'utf8')
const profiles = () => JSON.parse(read('profiles.json'))

test('public reference snapshot stays reproducible independently of editable Ilson instructions', () => {
  const { templates, profiles, source } = JSON.parse(read('upstream/codex.json'))
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  assert.equal(source.revision, 'def35dcf1e9d26e96d542cbe87d9db15d088cb6b')
  assert.equal(sha(templates['6.2']), 'aa47d2dee261594c4944241b646088730d74d87afa4da8d2da0554540a5e7623')
  assert.equal(sha(templates['6.3']), '6e6fec53f844610a8e2283eb363f6796ac96ae04a6ac9cdbaab04edc1b968655')
  assert.equal(sha(profiles['gpt-6.3-astra'].persistent), 'f13237bcc5af66c6bd936b34c06238ff5e984139a71b9fc16f19a104a93af829')
  const commentary = templates['6.2'].split('## Intermediate commentary')[1].split('\n## ')[0].trimEnd()
  assert.equal(sha('## Intermediate commentary' + commentary), '1992b5c533de434296db877a306197dbc8b5b2009dd63df702d06d2e77588cd5')
})

test('edits compose by common, model, effort and pair, before host boundaries', () => {
  const config = profiles()
  const sol = config.models['gpt-6.2-sol']
  delete config.priority // Older profiles compose the same way.
  config.common = ['[common]']
  sol.extra = ['[sol]']
  config.efforts.high = ['[high]']
  sol.efforts.high = ['[pair]']
  const data = parseGuidance(config, () => '[base]')
  const show = (model: string, effort: string) => composeGuidance(data, delivery, model, effort)
  const notes = (model: string, effort: string) => show(model, effort).split('\n\n# Pi host rules')[0]!.split('\n\n')
  assert.deepEqual(notes('openai/gpt-6.2-sol', 'high'), ['[base]', '[common]', '[sol]', '[high]', '[pair]'])
  assert.deepEqual(notes('gpt-6.2-astra', 'high'), ['[base]', '[common]', '[high]'])
  assert.deepEqual(notes('gpt-6.2-sol', 'medium'), ['[base]', '[common]', '[sol]'])
  assert.equal(show('other/gpt-6.2-sol', 'high'), '')
  const text = show('gpt-6.2-sol', 'high')
  assert.match(text, /Do not delegate work\./)
  assert.ok(text.endsWith(delivery))
  const deadline = Date.UTC(2027, 0, 1)
  const persistent = composeGuidance(data, delivery, 'gpt-6.3-astra', 'persistent', { taskDeadline: deadline })
  assert.ok(persistent.includes(new Date(deadline).toISOString()))
  assert.ok(persistent.endsWith(delivery))
})

test('task priorities precede the complete model base once for every supported profile', () => {
  const config = profiles()
  const data = parseGuidance(config, read)
  const priority = config.priority.join('\n\n')
  assert.match(priority, /required checks/)
  assert.match(priority, /first tool call/)
  for (const [id, model] of Object.entries(data.models)) {
    for (const effort of Object.keys(model.efforts)) {
      const text = composeGuidance(data, delivery, id, effort)
      const base = read(model.base).replaceAll('\r\n', '\n').trim()
      assert.ok(text.startsWith(priority + '\n\n' + base))
      assert.equal(text.split(priority).length, 2)
      assert.equal(text.split(base).length, 2)
      assert.ok(text.endsWith(delivery))
    }
  }
  assert.throws(() => parseGuidance({ ...config, priority: [''] }, read))
})

test('invalid edits fail before opening a session or loading files outside the catalog', () => {
  for (const base of ['../escape.md', '/escape.md', 'C:\\escape.md', 'upstream/codex.json']) {
    const config = profiles()
    config.models['gpt-6.2-sol'].base = base
    let reads = 0
    assert.throws(() => parseGuidance(config, () => { reads++; return 'unsafe' }))
    assert.equal(reads, 0)
  }
  const typo = profiles()
  typo.models['gpt-6.2-sol'].efforts.hihg = ['typo']
  assert.throws(() => parseGuidance(typo, read))
  const missing = profiles()
  delete missing.models['gpt-6.3-astra'].persistence
  assert.throws(() => parseGuidance(missing, read))
  assert.throws(() => parseGuidance(profiles(), () => '  \r\n'), /Invalid guidance fragment/)
})

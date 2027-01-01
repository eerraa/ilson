import assert from 'node:assert/strict'
import test from 'node:test'
import { discover } from '@earendil-works/pi-codemode/discovery'
import { scriptTools } from '../src/tools.ts'
import { buildCatalog } from '../src/worker/catalog-discovery.ts'
import { lookup, lookupLimits, redact } from '../src/worker/catalog-lookup.ts'
import type { CatalogEntry } from '../src/worker/catalog-types.ts'

const sample: CatalogEntry = {
  name: 'match-title', namespace: 'books', summary: 'Library records. Long second sentence that stays out.',
  description: 'Return one matching title. Second sentence with details that stay out of hints.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Private field note' }, limit: { type: 'integer' } }, required: ['query'] },
  outputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
}
function build(...entries: CatalogEntry[]) {
  const { tools, namespaces, routes } = buildCatalog(scriptTools, entries, 'Use relative paths.')
  return { tools, namespaces, routes }
}
const find = (catalog: ReturnType<typeof build>, ...args: unknown[]) => lookup(catalog, 'findTools', args) as { name: string, hint: string }[]
const groups = (catalog: ReturnType<typeof build>, ...args: unknown[]) =>
  lookup(catalog, 'listGroups', args) as { total: number, groups: { name: string, summary: string, tools: number }[], next?: number }

function synthetic(parts: number, size = 500) {
  return Array.from({ length: size }, (_, i) => ({
    ...sample, name: 'find-' + i, namespace: 'region' + Math.floor(i * parts / size), summary: 'Library records.',
    description: i === 236 ? 'Measure quartz resonance.' : 'Library records.',
    // The token review's shape: one input and one output field.
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  }))
}

test('findTools returns only names and one-line hints, never schemas, notes or later sentences', () => {
  const catalog = build(sample)
  const hits = find(catalog, 'matching title', { namespace: 'books', limit: 1 })
  assert.deepEqual(hits, [{ name: 'mcp__books__match_title', hint: 'Return one matching title. input {query, limit?}' }])
  assert.doesNotMatch(JSON.stringify(hits), /Second sentence|Private field note|outputSchema|integer/)
  // Same call shapes as the object form, and loose namespace spelling as Pi accepts.
  assert.deepEqual(find(catalog, { query: 'matching title', namespace: 'mcp__books', limit: 1 }), hits)
  const core = find(catalog, 'search lines', { namespace: 'ilson', limit: 1 })
  assert.equal(core[0]!.name, 'pc_grep')
  assert.match(core[0]!.hint, /^Search lines by literal text or JS regex \(literal:false\)\. \{/)
  assert.ok(core[0]!.hint.length <= lookupLimits.hintChars)
})

test('a Korean name keeps a callable tool of its own, and a Korean word is found with or without its ending', () => {
  const skill = (name: string, description: string) => ({ ...sample, name, namespace: 'skills', summary: 'Skills.', description })
  const catalog = build(skill('회의록', '회의록을 우리 형식으로 정리할 때 쓴다.'), skill('견적서', '견적을 낼 때 쓴다.'), skill('My Notes', 'Write notes.'))
  const minutes = find(catalog, '회의록')
  assert.equal(minutes.length, 1)
  assert.match(minutes[0]!.name, /^mcp__skills__n[0-9a-f]{8}$/)
  assert.match(minutes[0]!.hint, /^회의록: 회의록을 /)
  assert.equal(catalog.routes.get(minutes[0]!.name)!.name, '회의록')
  for (const query of ['회의록을', '형식', '정리']) assert.deepEqual(find(catalog, query).map(t => t.name), [minutes[0]!.name], query)
  assert.equal(find(catalog, '보고서').length, 0)
  assert.equal(find(catalog, 'notes')[0]!.name, 'mcp__skills__My_Notes')
  assert.equal(groups(catalog, '견적').total, 1)
})

test('findTools caps limit and answer size and rejects invalid arguments explicitly', () => {
  const catalog = build(...synthetic(1, 60))
  assert.equal(find(catalog, 'library', { limit: 1000 }).length, lookupLimits.findMax)
  assert.equal(find(catalog, 'library').length, lookupLimits.findDefault)
  assert.equal(find(catalog, '', { namespace: 'region0', limit: 3 }).length, 3)
  assert.equal(find(catalog, 'nothing-matches-this', { namespace: 'region0' }).length, 0)
  for (const limit of [0, -1, 1.5, '2']) assert.throws(() => find(catalog, 'library', { limit }), /limit/)
  assert.throws(() => find(catalog, 'x'.repeat(lookupLimits.queryChars + 1)), /query/)
  assert.throws(() => find(catalog), /needs a query or a namespace/)
  assert.throws(() => find(catalog, 'library', { namespace: 'absent' }), /No granted group "absent"\. Granted groups: region0/)
  assert.throws(() => find(catalog, 'library', { namespace: 3 }), /namespace/)
  // Very long reviewed names still produce a bounded answer.
  const long = Array.from({ length: 40 }, (_, i) => ({ ...sample, name: 'n' + i + '-' + 'x'.repeat(400), description: 'Library records.' }))
  const answer = find(build(...long), 'library', { limit: 20 })
  assert.ok(answer.length >= 1 && JSON.stringify(answer).length <= lookupLimits.answerChars)
})

test('one-line hints drop paths, URLs and opaque values', () => {
  assert.equal(redact('Reads C:\\Users\\me\\x.txt and \\\\host\\share\\y then /home/me/.ssh/key'), 'Reads <path> and <path> then <path>')
  assert.equal(redact('See https://example.com/a?b=c now'), 'See <url> now')
  assert.equal(redact('token sk1234567890abcdefghijklmnopqrstuvwxyz'), 'token <redacted>')
  assert.equal(redact('input/output and a_long_identifier_without_digits_at_all'), 'input/output and a_long_identifier_without_digits_at_all')
  const catalog = build({ ...sample, description: 'Open C:\\secret\\vault.kdbx for the user.' })
  assert.doesNotMatch(JSON.stringify(find(catalog, 'open', { namespace: 'books' })), /secret|vault/)
})

test('listGroups shows catalog groups only, bounded, searchable and paged', () => {
  assert.deepEqual(groups(build()), { total: 0, groups: [] })
  const two = build(...synthetic(2))
  const page = groups(two)
  assert.deepEqual(page, { total: 2, groups: [
    { name: 'region0', summary: 'Library records.', tools: 250 }, { name: 'region1', summary: 'Library records.', tools: 250 }] })
  assert.doesNotMatch(JSON.stringify(page), /pc_read|ilson|find_/)
  const many = build(...Array.from({ length: 120 }, (_, i) => ({ ...sample, namespace: 'g' + String(i).padStart(3, '0'),
    summary: i === 77 ? 'Measure quartz resonance in the lab.' : 'Library records. ' + 'Extra words. '.repeat(30) })))
  const first = groups(many)
  assert.equal(first.total, 120)
  assert.equal(first.groups.length, lookupLimits.groupsDefault)
  assert.equal(first.next, lookupLimits.groupsDefault)
  assert.ok(first.groups.every(g => g.summary.length <= lookupLimits.summaryChars))
  const capped = groups(many, { limit: 500, offset: 100 })
  assert.equal(capped.groups.length, 20)
  assert.equal(capped.next, undefined)
  assert.equal(groups(many, { limit: 500 }).groups.length, lookupLimits.groupsMax)
  assert.ok(JSON.stringify(groups(many, { limit: 50 })).length <= lookupLimits.answerChars)
  assert.deepEqual(groups(many, 'quartz').groups.map(g => g.name), ['g077'])
  assert.deepEqual(groups(many, { query: 'quartz resonance', limit: 1 }).groups.map(g => g.name), ['g077'])
  // Tool names and first sentences also find their group.
  assert.deepEqual(groups(two, 'quartz resonance').groups.map(g => g.name), ['region0'])
  for (const bad of [{ offset: -1 }, { limit: 0 }, 5]) assert.throws(() => groups(many, bad))
})

test('listGroups includes pagination metadata in its JSON budget and skips no groups', () => {
  for (const length of [75, 76, 77, 78, 79, 80]) {
    const entries = Array.from({ length: 105 }, (_, i) => ({
      ...sample, namespace: 'test' + String(i).padStart(3, '0'), summary: 'x'.repeat(length),
    }))
    const catalog = build(...entries)
    const names: string[] = []
    for (;;) {
      const page = groups(catalog, { limit: 50, offset: names.length })
      assert.ok(JSON.stringify(page).length <= lookupLimits.answerChars)
      assert.ok(page.groups.length)
      names.push(...page.groups.map(g => g.name))
      if (page.next === undefined) break
      assert.equal(page.next, names.length)
    }
    assert.deepEqual(names, entries.map(e => e.namespace))
  }
})

test('500 tools in 2 or 20 groups: findTools limit 1 returns exactly the target, where Pi api returns the group', t => {
  for (const parts of [2, 20]) {
    const catalog = build(...synthetic(parts))
    const namespace = 'region' + Math.floor(236 * parts / 500)
    const hits = find(catalog, 'quartz resonance', { namespace, limit: 1 })
    assert.deepEqual(hits.map(h => h.name), ['mcp__' + namespace + '__find_236'])
    const api = String(discover(catalog, 'api', [{ query: 'quartz resonance', namespace, limit: 1 }]))
    const apiCount = (api.match(/tools\.mcp__region\d+__find_\d+\(/g) || []).length
    // Existing Pi behavior is kept: a small group is shown whole even with limit 1.
    assert.equal(apiCount, parts === 20 ? 25 : 1)
    t.diagnostic(JSON.stringify({ parts, findBytes: Buffer.byteLength(JSON.stringify(hits)), apiBytes: Buffer.byteLength(JSON.stringify(api)), apiCount }))
    assert.ok(Buffer.byteLength(JSON.stringify(hits)) < 200)
  }
})

test('hints never show an unclear input as {} and mark sessions, limited values and alternatives', () => {
  const id = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
  const base = { namespace: 'sample', summary: 'Synthetic', description: 'Select one.' }
  const catalog = build(
    { ...base, name: 'ref', inputSchema: { type: 'object', $ref: '#/$defs/id', $defs: { id } } },
    { ...base, name: 'all', inputSchema: { type: 'object', allOf: [id] } },
    { ...base, name: 'mixed', inputSchema: { type: 'object', properties: { a: {}, b: {} }, required: ['a'], if: { required: ['a'] }, then: { required: ['b'] } } },
    { ...base, name: 'many', inputSchema: { type: 'object', anyOf: [id, id, id, id, id] } },
    { ...base, name: 'choice', inputSchema: { type: 'object', anyOf: [id, { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }] } },
    { ...base, name: 'state', inputSchema: id, reuse: true },
    { ...base, name: 'state-ref', inputSchema: { type: 'object', $ref: '#/$defs/id', $defs: { id } }, reuse: true },
    { ...base, name: 'fixed', inputSchema: { type: 'object', properties: { mode: { const: 'private-mode-value' },
      kind: { enum: ['alpha-secret', 'beta-secret'] }, only: { enum: ['single-secret'] }, q: { type: 'string' } }, required: ['mode', 'q'] } },
    { ...base, name: 'empty', inputSchema: { type: 'object' } },
  )
  const hints = Object.fromEntries(find(catalog, { namespace: 'sample', limit: 20 }).map(h => [h.name.replace('mcp__sample__', ''), h.hint]))
  assert.equal(hints.ref, 'Select one. input: check api(name)')
  assert.equal(hints.all, 'Select one. input: check api(name)')
  assert.equal(hints.many, 'Select one. input: check api(name)')
  assert.equal(hints.mixed, 'Select one. input {a, b?} check api(name)')
  assert.equal(hints.choice, 'Select one. input {(id | url)}')
  assert.equal(hints.state, 'Select one. input {id} expectedSession? from result.session')
  assert.equal(hints.state_ref, 'Select one. input: check api(name), expectedSession? from result.session')
  assert.equal(hints.fixed, 'Select one. input {mode:const, q, kind:enum?, only:const?}')
  assert.equal(hints.empty, 'Select one. input {}')
  // Only reusable entries mention expectedSession, and fixed values never appear.
  assert.deepEqual(Object.keys(hints).filter(k => hints[k]!.includes('expectedSession')), ['state', 'state_ref'])
  assert.doesNotMatch(JSON.stringify(hints), /private-mode-value|secret/)
})

test('core hints show pc_exec alternatives and clipping shortens only the sentence', () => {
  const catalog = build()
  const exec = find(catalog, { namespace: 'ilson', limit: 20 }).find(h => h.name === 'pc_exec')!
  assert.match(exec.hint, /\{op, \(script, shell:enum \| program, args\), cwd\?, timeoutSeconds\?, waitSeconds\?, track\?, produces\?\}$/)
  const write = find(catalog, { namespace: 'ilson', limit: 20 }).find(h => h.name === 'pc_write')!
  assert.match(write.hint, /\{path, op, mode:enum, content, base\?\}$/)
  for (const hit of find(catalog, { namespace: 'ilson', limit: 20 })) assert.ok(hit.hint.length <= lookupLimits.hintChars, hit.name)

  const props = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['field_number_' + i + '_with_a_long_name', {}]))
  const long = build({ ...sample, description: 'Word '.repeat(80) + 'at C:\\Users\\me\\private.txt.',
    inputSchema: { type: 'object', properties: props, required: ['field_number_0_with_a_long_name'] } })
  const [hit] = find(long, { namespace: 'books', limit: 1 })
  assert.ok(hit!.hint.length <= lookupLimits.hintChars)
  assert.match(hit!.hint, /… input \{field_number_0_with_a_long_name, field_number_1_with_a_long_name\?, .*…\}$/)
  assert.doesNotMatch(hit!.hint, /private|Users/)
})

test('lookup refuses misplaced or unknown options instead of widening the search', () => {
  const make = (namespace: string, name: string): CatalogEntry => ({ namespace, name, summary: 'Demo', description: 'Lookup item.', inputSchema: { type: 'object' } })
  const catalog = build(make('books', 'quartz__bar'), make('other', 'get'))
  assert.deepEqual(find(catalog, 'lookup', { namespace: 'books' }).map(h => h.name), ['mcp__books__quartz__bar'])
  for (const args of [['lookup', 'books'], ['lookup', { group: 'books' }], ['lookup', { namespace: '' }], ['lookup', { namespace: '  ' }],
    [{ query: 'lookup' }, { namespace: 'books' }], ['lookup', { namespace: 'books' }, 1], [{ q: 'lookup', namespace: 'books' }],
    ['lookup', { query: 'other', namespace: 'books' }], ['lookup', ['books']]]) {
    assert.throws(() => find(catalog, ...args), /findTools\(\)/, JSON.stringify(args))
  }
  for (const args of [['quartz', 'books'], [{ namespace: 'books' }], ['quartz', { limit: 1 }, {}], [{ query: 'quartz' }, { limit: 1 }]]) {
    assert.throws(() => groups(catalog, ...args), /listGroups\(\)/, JSON.stringify(args))
  }
  assert.deepEqual(groups(catalog, 'quartz', { limit: 1 }).groups.map(g => g.name), ['books'])
  // A double underscore inside a tool name keeps both parts searchable.
  assert.deepEqual(groups(catalog, 'quartz').groups.map(g => g.name), ['books'])
  assert.deepEqual(groups(catalog, 'bar').groups.map(g => g.name), ['books'])
  assert.deepEqual(find(catalog, 'quartz').map(h => h.name), ['mcp__books__quartz__bar'])
})

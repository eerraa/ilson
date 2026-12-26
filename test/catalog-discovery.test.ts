import assert from 'node:assert/strict'
import test from 'node:test'
import { discover } from '@earendil-works/pi-codemode/discovery'
import { scriptTools } from '../src/tools.ts'
import { buildCatalog } from '../src/worker/catalog-discovery.ts'
import type { CatalogEntry } from '../src/worker/catalog-types.ts'

const instructions = 'Use relative paths.'
const sample: CatalogEntry = {
  name: 'match-title', namespace: 'books_2', summary: 'Library records.',
  description: 'Return one matching title.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  outputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
}
const build = (...entries: CatalogEntry[]) => buildCatalog(scriptTools, entries, instructions)

test('empty catalog preserves every existing core signature and lookup', () => {
  const catalog = build()
  const brief = scriptTools.map(tool => ({
    ...tool, description: tool.description.split('\n', 1)[0],
    inputSchema: JSON.parse(JSON.stringify(tool.overviewInput ?? tool.inputSchema, (k, v) => k === 'description' ? undefined : v)),
  }))
  const namespaces = [{ name: 'ilson', description: 'Files, search, changes and jobs on the assigned PC.', instructions }]
  assert.equal(catalog.overview(), discover({ tools: brief, namespaces }, 'api', brief.map(t => t.name)))
  assert.deepEqual(scriptTools.filter(t => t.overviewInput).map(t => t.name), ['pc_exec'])
  const exec = scriptTools.find(t => t.name === 'pc_exec')!
  const [common, variants] = exec.overviewInput!.allOf
  for (const [i, branch] of (exec.inputSchema.anyOf as any[]).entries()) {
    const variant = (variants!.anyOf as any[])[i]
    assert.deepEqual({ ...common!.properties, ...variant.properties }, branch.properties)
    assert.deepEqual([...(common!.required ?? []), ...variant.required], branch.required)
  }
  assert.deepEqual(catalog.namespaces, namespaces)
  assert.deepEqual(catalog.tools, scriptTools)
  assert.equal(catalog.routes.size, 0)
})

test('one namespace advertises public fields, required envelopes and the original route', () => {
  const entry = { ...sample, command: 'private-helper', cwd: 'private-folder', args: ['private-arg'] }
  const catalog = build(entry)
  const name = 'mcp__books_2__match_title'
  assert.equal(catalog.routes.get(name)?.name, 'match-title')
  assert.equal(catalog.routes.has('pc_read'), false)
  const detail = String(discover(catalog, 'api', ['books_2.match_title']))
  assert.match(detail, /mcp__books_2__match_title\(args: \{ op: string; input: \{ query: string \} \}/)
  assert.match(detail, /value: \{ title: string \}; job: string/)
  assert.match(detail, /error: \{ code: string; message: string \}; job\?: string/)
  assert.match(detail, /op and input unchanged/)
  assert.match(catalog.overview(), /- books_2: Library records\./)
  assert.doesNotMatch(catalog.overview(), /match_title|matching title/)
  assert.doesNotMatch(JSON.stringify([catalog.tools, catalog.namespaces, detail]), /private-/)
  assert.deepEqual((discover(catalog, 'describeNamespace', ['books_2']) as { tools: string[] }).tools, [name])
  assert.match(String(discover(catalog, 'describeTool', [name])), /query: string/)
  assert.match(String(discover(build({ ...sample, outputSchema: undefined }), 'api', [name])), /value: unknown/)
})

test('local refs in input and output remain relative to their original documents', () => {
  const schema = (type: string) => ({
    type: 'object', properties: { id: { $ref: '#/$defs/Id' } }, required: ['id'], $defs: { Id: { type } },
  })
  const entry = { ...sample, inputSchema: schema('integer'), outputSchema: schema('string') }
  const detail = String(discover(build(entry), 'api', ['mcp__books_2__match_title']))
  assert.match(detail, /input: \{ id: number \}.*value: \{ id: string \}/)
  assert.deepEqual(entry.inputSchema, schema('integer'))
})

test('ambiguous Pi identifiers, invalid schemas and namespace conflicts fail explicitly', () => {
  for (const namespace of ['ilson', 'Books', 'a__b', 'x_', '1a', 'a'.repeat(49)]) {
    assert.throws(() => build({ ...sample, namespace }), /namespace/)
  }
  for (const name of ['match-title', 'match.title', 'match_title', 'MatchTitle']) {
    assert.throws(() => build(sample, { ...sample, name }), /ambiguous/)
  }
  assert.throws(() => build({ ...sample, name: '' }), /tool name/)
  assert.throws(() => build(sample, { ...sample, name: 'new', summary: 'Other.' }), /summaries/)
  for (const inputSchema of [{}, { type: 'string' }, { type: 'object', required: [2] }, { type: 'object', properties: [] }]) {
    assert.throws(() => build({ ...sample, inputSchema }), /input schema/)
  }
})

test('500 tools stay out of api() and Pi ranks qualified searches across and within namespaces', t => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    ...sample, name: 'find-' + (i % 250), namespace: i < 250 ? 'west' : 'east',
    description: i % 250 === 236 ? 'Measure quartz resonance.' : 'Library records.',
  }))
  const catalog = build(...entries)
  assert.equal(catalog.routes.size, 500)
  assert.equal(catalog.tools.length, 508)
  const overview = catalog.overview()
  const growth = Buffer.byteLength(overview) - Buffer.byteLength(build().overview())
  t.diagnostic('500 tools, 2 namespaces, overview growth: ' + growth + ' bytes')
  assert.ok(growth < 300)
  assert.doesNotMatch(overview, /find_|resonance/)
  assert.equal(overview.match(/Library records\./g)?.length, 2)
  const search = (options: object) =>
    (discover(catalog, 'searchTools', ['quartz resonance', options]) as { name: string }[]).map(t => t.name)
  assert.deepEqual(search({ limit: 2 }), ['mcp__west__find_236', 'mcp__east__find_236'])
  assert.deepEqual(search({ namespace: 'east' }), ['mcp__east__find_236'])
  const answer = String(discover(catalog, 'api', [{ query: 'quartz resonance', namespace: 'east' }]))
  assert.match(answer, /tools\.mcp__east__find_236/)
  assert.doesNotMatch(answer, /west/)
})

test('namespace selection finds each of 20 identical targets among 500 tools', t => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    ...sample, namespace: 'region' + Math.floor(i / 25),
    name: i % 25 === 0 ? 'export-invoice' : 'other-' + i,
    description: i % 25 === 0 ? 'Export invoice.' : 'Other records.',
  }))
  const catalog = build(...entries)
  const search = (options: object) =>
    (discover(catalog, 'searchTools', ['export invoice', options]) as { name: string }[]).map(t => t.name)
  const global = search({ limit: 6 })
  let hits = 0
  for (let i = 0; i < 20; i++) {
    const namespace = 'region' + i
    const target = 'mcp__' + namespace + '__export_invoice'
    if (global.includes(target)) hits++
    assert.deepEqual(search({ namespace, limit: 1 }), [target])
  }
  const bytes = Buffer.byteLength(catalog.overview()) - Buffer.byteLength(build().overview())
  t.diagnostic('500 tools, 20 namespaces, overview growth: ' + bytes + ' bytes, global top 6: ' + hits + '/20, namespace top 1: 20/20')
  assert.ok(bytes < 1500)
  assert.equal(hits, 6)
})

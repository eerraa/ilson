// Cheap discovery for scripts: names and one-line hints instead of Pi declarations.
// api(), searchTools(), describeTool() and describeNamespace() stay as they are for detail.
// The catalog given here already holds only the core tools and the granted catalog entries.
import { searchCatalog } from '@earendil-works/pi-codemode/discovery'
import type { DiscoveryCatalog, DiscoveryNamespace, DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import { toCodemodeIdentifier } from '@earendil-works/pi-codemode/names'
import type { CatalogEntry, Schema } from './catalog-types.ts'

export const LOOKUP_GLOBALS = ['findTools', 'listGroups'] as const
type LookupGlobal = (typeof LOOKUP_GLOBALS)[number]

// Hard caps. A result never exceeds answerChars of JSON, whatever the catalog holds.
export const lookupLimits = {
  findDefault: 5, findMax: 20, groupsDefault: 20, groupsMax: 50,
  queryChars: 200, hintChars: 160, sentenceChars: 100, summaryChars: 80, fields: 8, argsChars: 110, answerChars: 6000,
} as const

// Hint notation: "a" required, "a?" optional, "a:enum" or "a:const" a constrained value that is not shown,
// "(a, b | c)" one of the alternatives, "…" more fields, and this marker when the shape needs api(name).
const hintDetail = 'check api(name)'
const session = 'expectedSession? from result.session'

type ToolHint = { name: string, hint: string }
type GroupPage = { total: number, groups: { name: string, summary: string, tools: number }[], next?: number, unavailable?: string }
// unusable: which granted catalogs are left out now, in words for the agent.
type Catalog = DiscoveryCatalog & { routes: ReadonlyMap<string, CatalogEntry>, unusable?: string }

const core = 'ilson'

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Best-effort filtering of reviewed metadata. Never rely on this to sanitize secrets.
export function redact(text: string) {
  return text
    .replace(/\\\\[^\s"'`<>|]+/g, '<path>')
    .replace(/\b[A-Za-z]:[\\/][^\s"'`<>|]*/g, '<path>')
    .replace(/(^|[\s("'`=])(?:~|\.{1,2})?\/(?:[^\s/"'`<>|]+\/)+[^\s"'`<>|]*/g, '$1<path>')
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+/g, '<url>')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, word => /\d/.test(word) && /[A-Za-z]/.test(word) ? '<redacted>' : word)
}

export function clip(text: string, chars: number) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= chars ? flat : flat.slice(0, Math.max(chars - 1, 0)).trimEnd() + '…'
}

// Same rule as Pi: up to the first period followed by whitespace, or the first line.
export function firstSentence(text: string) {
  return (/^(?:[^.\n]|\.(?=\S))*\.?/.exec(text.trim())?.[0] ?? text).trim()
}

// --- Input shapes. A hint shows only what a plain object schema states for certain.

// Keywords whose rules a list of field names cannot show. anyOf and oneOf are handled as alternatives.
const unclear = ['allOf', '$ref', '$dynamicRef', 'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas',
  'dependencies', 'patternProperties', 'propertyNames', 'minProperties', 'maxProperties', 'unevaluatedProperties']
const branching = ['anyOf', 'oneOf']

type Field = { key: string, required: boolean, shown: string }
type Shape = { fields: Field[], alternatives?: Field[][], unclear: boolean }

function fieldName(key: string, property: unknown, required: boolean) {
  if (redact(key) !== key) return '…'
  const name = /^[A-Za-z_$][\w$]{0,31}$/.test(key) ? key : JSON.stringify(key.slice(0, 30))
  // Constrained values are marked, never listed: a reviewed value may be long or sensitive.
  const fixed = isObject(property) && (Object.hasOwn(property, 'const') ||
    (Array.isArray(property.enum) && property.enum.length === 1)) ? ':const'
    : isObject(property) && Array.isArray(property.enum) ? ':enum' : ''
  return name + fixed + (required ? '' : '?')
}

// Fields of a plain object schema, or undefined when its own keywords go beyond properties and required.
function plain(schema: unknown, extra: Record<string, unknown> = {}, extraRequired: unknown[] = []): Field[] | undefined {
  if (!isObject(schema)) return undefined
  if (schema.type !== undefined && schema.type !== 'object') return undefined
  if (schema.properties !== undefined && !isObject(schema.properties)) return undefined
  if (unclear.some(key => Object.hasOwn(schema, key)) || branching.some(key => Object.hasOwn(schema, key))) return undefined
  const properties = { ...extra, ...(schema.properties as Record<string, unknown> | undefined) }
  const required = new Set([...extraRequired, ...(Array.isArray(schema.required) ? schema.required : [])]
    .filter((key): key is string => typeof key === 'string'))
  const keys = [...new Set([...Object.keys(properties), ...required])]
  return keys.map(key => ({ key, required: required.has(key), shown: fieldName(key, properties[key], required.has(key)) }))
}

function shapeOf(schema: Schema | undefined): Shape {
  if (!isObject(schema)) return { fields: [], unclear: true }
  const direct = plain(schema)
  if (direct) return { fields: direct, unclear: false }
  const properties = isObject(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : []
  const top = (): Field[] => Object.keys(properties).map(key =>
    ({ key, required: required.includes(key), shown: fieldName(key, properties[key], required.includes(key)) }))
  const used = branching.filter(key => Object.hasOwn(schema, key))
  const branches = used.length === 1 ? schema[used[0]!] : undefined
  if (unclear.some(key => Object.hasOwn(schema, key)) || !Array.isArray(branches) || !branches.length || branches.length > 4 ||
      (schema.type !== undefined && schema.type !== 'object')) return { fields: top(), unclear: true }
  const alternatives = branches.map(branch => plain(branch, properties, required))
  if (alternatives.some(fields => !fields)) return { fields: top(), unclear: true }
  // Fields every branch states alike are shown once; the rest become alternatives.
  const all = alternatives as Field[][]
  const shared = all[0]!.filter(field => all.every(fields => fields.some(f => f.key === field.key && f.shown === field.shown)))
  const sharedKeys = new Set(shared.map(f => f.key))
  const rest = all.map(fields => fields.filter(f => !sharedKeys.has(f.key)))
  return { fields: shared, alternatives: rest.some(fields => fields.length) ? rest : undefined, unclear: false }
}

// Render within a character budget: required shared fields, the alternatives, then optional shared fields.
function render(shape: Shape, budget: number) {
  const parts: string[] = []
  let used = 2
  let cut = false
  const add = (text: string) => {
    const cost = text.length + (parts.length ? 2 : 0)
    if (cut || parts.length >= lookupLimits.fields || used + cost > budget - 3) { cut = true; return }
    parts.push(text)
    used += cost
  }
  for (const field of shape.fields) if (field.required) add(field.shown)
  if (shape.alternatives) add('(' + shape.alternatives.map(fields => fields.map(f => f.shown).join(', ') || 'none').join(' | ') + ')')
  for (const field of shape.fields) if (!field.required) add(field.shown)
  if (cut) parts.push('…')
  return '{' + parts.join(', ') + '}'
}

function args(schema: Schema | undefined, entry: CatalogEntry | undefined) {
  // Keep the document and its resource metadata in the sandbox unless the caller needs them.
  if (entry?.skill) return 'input {} for SKILL.md or {path,version}. Filter value.text. Follow nextCursor.'
  const shape = shapeOf(schema)
  const prefix = entry ? 'input ' : ''
  const suffix = [shape.unclear && hintDetail, entry?.reuse && session].filter(Boolean).join(', ')
  const budget = lookupLimits.argsChars - prefix.length - (suffix ? suffix.length + 1 : 0)
  // An unclear shape with no certain fields is not shown as {}: that would read as "no input".
  const fields = shape.unclear && !shape.fields.length ? '' : render(shape, budget)
  return [fields ? prefix + fields : prefix.trim(), suffix].filter(Boolean).join(fields ? ' ' : ': ')
}

// "<first sentence> input {a, b?}" for catalog tools, "<first sentence> {a, b?}" for core tools.
// The input part is built first so clipping only ever shortens the sentence.
function hint(tool: DiscoveryTool, entry: CatalogEntry | undefined) {
  const shown = entry ? args(entry.inputSchema, entry) : args(tool.inputSchema as Schema, undefined)
  const room = lookupLimits.hintChars - (shown ? shown.length + 1 : 0)
  const sentence = clip(redact(firstSentence(tool.description ?? '')), Math.min(lookupLimits.sentenceChars, room))
  return clip([sentence, shown].filter(Boolean).join(' '), lookupLimits.hintChars)
}

function looseName(name: string) {
  return toCodemodeIdentifier(name.trim().replace(/[./]/g, '__')).toLowerCase().replace(/^mcp__/, '')
}

function groupsOf(catalog: Catalog) {
  return catalog.namespaces.filter(ns => ns.name !== core)
}

function findGroup(catalog: Catalog, name: string): DiscoveryNamespace {
  const wanted = looseName(name)
  const found = catalog.namespaces.find(ns => looseName(ns.name) === wanted)
  if (found) return found
  const known = groupsOf(catalog).map(ns => ns.name)
  const list = known.length ? ' Granted groups: ' + clip(known.join(', '), 120) : ' No catalog groups are granted.'
  throw new Error('No granted group "' + clip(name, 48) + '".' + list + ' Core tools are in group ilson.' + (catalog.unusable ? ' ' + catalog.unusable : ''))
}

function limitOf(value: unknown, fallback: number, max: number, global: string) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(global + '() limit must be a positive integer')
  return Math.min(value, max)
}

function queryOf(value: unknown, global: string) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(global + '() query must be a string')
  if (value.length > lookupLimits.queryChars) throw new Error(global + '() query is limited to ' + lookupLimits.queryChars + ' characters')
  return value.trim()
}

// Unknown or misplaced options are refused: ignoring one would widen the search without saying so.
function optionsOf(value: unknown, allowed: readonly string[], usage: string, global: string) {
  if (value === undefined || value === null) return {}
  if (!isObject(value)) throw new Error(global + '() options must be an object. Use ' + usage)
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(global + '() has no option "' + clip(key, 32) + '". Use ' + usage)
  }
  return value
}

function bounded<T>(items: T[], overhead = 0) {
  const kept: T[] = []
  let chars = 2 + overhead
  for (const item of items) {
    chars += JSON.stringify(item).length + (kept.length ? 1 : 0)
    if (chars > lookupLimits.answerChars) break
    kept.push(item)
  }
  return kept
}

// Korean words carry endings: 회의록 and 회의록을 are one word to a reader but two to the ranker.
// Add the catalog's own words that begin a query word, or that it begins.
function search(catalog: DiscoveryCatalog, query: string, limit: number, within?: DiscoveryNamespace[]) {
  const words = (text: string) => text.normalize('NFC').match(/[가-힣]{2,}/g) ?? []
  const wanted = [...new Set(words(query))]
  if (!wanted.length) return searchCatalog(catalog, query, limit, within)
  const known = new Set([...catalog.tools, ...catalog.namespaces].flatMap(item => words(item.description ?? '')))
  const related = [...known].filter(word => wanted.some(w => word !== w && (word.startsWith(w) || w.startsWith(word))))
  return searchCatalog(catalog, [query, ...related.slice(0, 64)].join(' '), limit, within)
}

const findUsage = 'findTools("what", {namespace?, limit?}) or findTools({query?, namespace?, limit?}).'
const groupsUsage = 'listGroups("what", {limit?, offset?}) or listGroups({query?, limit?, offset?}).'

// Either (query, options?) or (options). The query may sit in the options only in the second form.
function split(args: unknown[], keys: readonly string[], usage: string, global: string) {
  if (args.length > 2) throw new Error(global + '() takes at most two arguments. Use ' + usage)
  const [first, second] = args
  if (isObject(first)) {
    if (second !== undefined) throw new Error(global + '() takes options once. Use ' + usage)
    const options = optionsOf(first, ['query', ...keys], usage, global)
    return { query: queryOf(options.query, global), options }
  }
  if (first !== undefined && first !== null && typeof first !== 'string') throw new Error(global + '() expects a query string or options. Use ' + usage)
  return { query: queryOf(first, global), options: optionsOf(second, keys, usage, global) }
}

function findTools(catalog: Catalog, args: unknown[]): ToolHint[] {
  const { query, options } = split(args, ['namespace', 'limit'], findUsage, 'findTools')
  const namespace = options.namespace
  if (namespace !== undefined && namespace !== null && (typeof namespace !== 'string' || !namespace.trim())) {
    throw new Error('findTools() namespace must name a group. listGroups() lists granted groups.')
  }
  const limit = limitOf(options.limit, lookupLimits.findDefault, lookupLimits.findMax, 'findTools')
  const within = typeof namespace === 'string' ? [findGroup(catalog, namespace)] : undefined
  let found: DiscoveryTool[]
  if (query) found = search(catalog, query, limit, within)
  else if (within) found = catalog.tools.filter(tool => tool.namespace === within[0]!.name).slice(0, limit)
  else throw new Error('findTools() needs a query or a namespace. listGroups() lists granted groups.')
  return bounded(found.map(tool => ({ name: toCodemodeIdentifier(tool.name), hint: hint(tool, catalog.routes.get(tool.name)) })))
}

// The tool's own name within its group: only the group prefix is removed, so "a__b" keeps both parts.
function localName(tool: DiscoveryTool) {
  const prefix = 'mcp__' + tool.namespace + '__'
  return tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name
}

// listGroups(query?, {limit?, offset?}) or listGroups({query?, limit?, offset?}): granted catalog groups only.
function listGroups(catalog: Catalog, args: unknown[]): GroupPage {
  const { query, options } = split(args, ['limit', 'offset'], groupsUsage, 'listGroups')
  const limit = limitOf(options.limit, lookupLimits.groupsDefault, lookupLimits.groupsMax, 'listGroups')
  const offset = options.offset ?? 0
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) throw new Error('listGroups() offset must be a nonnegative integer')
  const groups = groupsOf(catalog)
  const members = new Map(groups.map(ns => [ns.name, [] as DiscoveryTool[]]))
  for (const tool of catalog.tools) if (tool.namespace) members.get(tool.namespace)?.push(tool)
  let ordered = [...groups].sort((a, b) => a.name.localeCompare(b.name))
  if (query) {
    // Rank each group as one document: its name, summary and its tools' names and first sentences.
    const documents = ordered.map(ns => ({
      name: ns.name,
      description: [ns.description ?? '', ...members.get(ns.name)!
        .map(t => localName(t) + ' ' + firstSentence(t.description ?? ''))].join(' '),
    }))
    const ranked = search({ tools: documents, namespaces: [] }, query, documents.length)
    const byName = new Map(groups.map(ns => [ns.name, ns]))
    ordered = ranked.map(doc => byName.get(doc.name)!)
  }
  // Include the page envelope. A next offset can never have more digits than total.
  const missing = catalog.unusable ? { unavailable: catalog.unusable } : {}
  const overhead = JSON.stringify({ total: ordered.length, groups: [], next: ordered.length, ...missing }).length - 2
  const page = bounded(ordered.slice(offset, offset + limit).map(ns => ({
    name: ns.name, summary: clip(redact(firstSentence(ns.description ?? '')), lookupLimits.summaryChars), tools: members.get(ns.name)!.length,
  })), overhead)
  const end = offset + page.length
  return { total: ordered.length, groups: page, ...(end < ordered.length && { next: end }), ...missing }
}

export function lookup(catalog: Catalog, global: LookupGlobal, args: unknown[]) {
  return global === 'findTools' ? findTools(catalog, args) : listGroups(catalog, args)
}

// Appended to api() only when catalog groups are granted.
export const lookupNote = '// Cheaper: listGroups() for granted groups, findTools("what", {namespace, limit}) for names with one-line hints.'

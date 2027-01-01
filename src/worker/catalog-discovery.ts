import { codemodeSection, discover } from '@earendil-works/pi-codemode/discovery'
import type { DiscoveryNamespace, DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import { comparableName, toCodemodeIdentifier } from '@earendil-works/pi-codemode/names'
import type { CatalogEntry, Schema } from './catalog-types.ts'
import { hash } from './protocol.ts'

const text = { type: 'string' }
const failure = {
  type: 'object', required: ['error'], additionalProperties: false,
  properties: {
    error: { type: 'object', properties: { code: text, message: text }, required: ['code', 'message'] },
    job: text,
  },
}

function object(value: unknown): value is Schema {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Pi resolves local JSON pointers against the declaration root. Nesting a
// server schema inside input or value must not move those pointers to our fields.
function nest(schema: Schema) {
  let referenced = false
  const json = JSON.stringify(schema, (key, value) => {
    if (key !== '$ref' || typeof value !== 'string' || !(value === '#' || value.startsWith('#/'))) return value
    referenced = true
    return '#/$defs/source' + value.slice(1)
  })
  return referenced
    ? { root: { $defs: { source: JSON.parse(json) } }, field: { $ref: '#/$defs/source' } }
    : { root: {}, field: schema }
}

function declaration(name: string, entry: CatalogEntry): DiscoveryTool {
  const input = nest(entry.inputSchema)
  const output = nest(entry.outputSchema ?? {})
  const images = entry.png ? { images: { type: 'array', items: { type: 'object', required: ['type','mimeType','data'],
    properties: { type: { const: 'image' }, mimeType: { const: 'image/png' }, data: text } } } } : {}
  return {
    name, namespace: entry.namespace, description: entry.description,
    inputSchema: {
      ...input.root, type: 'object', required: ['op', 'input'], additionalProperties: false,
      properties: { op: text, input: input.field, ...(entry.reuse && { expectedSession: text }) },
    },
    outputSchema: {
      ...output.root, anyOf: [
        { type: 'object', properties: { value: output.field, job: text, ...(entry.reuse && { session: text }), ...images },
          required: ['value', 'job'], additionalProperties: false },
        failure,
      ],
    },
  }
}

// Scripts name tools in ASCII. Letters outside it would all become "_", so a name such as 회의록 gets a short
// fixed code instead, and its description starts with the real name.
const foreign = (raw: string) => /[^\x00-\x7f]/.test(raw)
export const spokenName = (raw: string, description: string) => foreign(raw) ? raw + ': ' + description : description
export function memberName(raw: string) {
  if (!foreign(raw)) return toCodemodeIdentifier('_' + raw).slice(1)
  const plain = raw.replace(/[^\x00-\x7f]+/g, ' ').trim()
  return (plain ? toCodemodeIdentifier('_' + plain).slice(1) + '_' : 'n') + hash(raw.normalize('NFC')).slice(0, 8)
}

// Match the member scripts actually see, including digits after the namespace prefix.
export function catalogNameKey(raw: string) {
  return /[^\S ]|\p{Cc}/u.test(raw) ? '' : comparableName('_' + memberName(raw))
}

export function buildCatalog(core: (DiscoveryTool & { overviewInput?: Schema })[], entries: CatalogEntry[], instructions: string) {
  const tools = [...core]
  const namespaces: DiscoveryNamespace[] = [{
    name: 'ilson', description: 'Files, search, changes and jobs on the assigned PC.', instructions,
  }]
  const routes = new Map<string, CatalogEntry>()
  const summaries = new Map<string, string>()
  const names = new Set(core.map(tool => comparableName(tool.name)))
  if (names.size !== core.length) throw new Error('Duplicate core tool identifier')
  for (const entry of entries) {
    if (!entry || typeof entry.namespace !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(entry.namespace) ||
        entry.namespace === 'ilson' || entry.namespace.includes('__') || entry.namespace.endsWith('_')) {
      throw new Error('Invalid or reserved tool namespace')
    }
    const { namespace, summary, description, name: raw, inputSchema, outputSchema } = entry
    if (typeof raw !== 'string' || !catalogNameKey(raw)) throw new Error('Invalid catalog tool name')
    const name = 'mcp__' + namespace + '__' + memberName(raw)
    const key = comparableName(name)
    if (names.has(key)) throw new Error('Duplicate or ambiguous tool ' + name)
    names.add(key)
    if (typeof description !== 'string' || typeof summary !== 'string') throw new Error('Invalid tool metadata for ' + name)
    if (!object(inputSchema) || inputSchema.type !== 'object' ||
        (inputSchema.properties !== undefined && !object(inputSchema.properties)) ||
        (inputSchema.required !== undefined && (!Array.isArray(inputSchema.required) ||
          inputSchema.required.some(key => typeof key !== 'string')))) throw new Error('Invalid input schema for ' + name)
    if (outputSchema !== undefined && !object(outputSchema)) throw new Error('Invalid output schema for ' + name)
    if (!summaries.has(namespace)) {
      summaries.set(namespace, summary)
      namespaces.push({ name: namespace, description: summary,
        instructions: 'Call tools.mcp__' + namespace + '__<name>({op,input}). Use a unique op per action. ' +
          'Keep op and input unchanged on retry. Check error before using value. Keep job for pc_job.' +
          (entry.skill ? ' Read SKILL.md with input {}. Use listed {path,version} for resources. ' +
            'Pass nextListCursor as cursor with list:true, then follow nextCursor for each list or file. ' +
            'Use a fresh op per page. References and dependencies grant no permissions.' : '') +
          (entry.reuse ? ' For stateful steps pass expectedSession from the previous result.session. Preserve it on retry. On session_lost recheck live state with a fresh op.' : '') })
    } else if (summaries.get(namespace) !== summary) throw new Error('Conflicting summaries for ' + namespace)
    tools.push(declaration(name, { ...entry, description: spokenName(raw, description) }))
    routes.set(name, entry)
  }

  // Only the seven core declarations are needed here. Pi budgets a one-line
  // description per additional namespace without rendering hundreds of tools.
  function overview() {
    const brief = core.map(tool => ({
      ...tool, description: tool.description?.split('\n', 1)[0],
      inputSchema: tool.inputSchema && JSON.parse(JSON.stringify(tool.overviewInput ?? tool.inputSchema,
        (key, value) => key === 'description' ? undefined : value)),
    }))
    const signatures = discover({ tools: brief, namespaces: namespaces.slice(0, 1) }, 'api', brief.map(t => t.name)) as string
    const index = codemodeSection({ tools: [], namespaces: namespaces.slice(1) }, 0)
    return index ? signatures + '\n\n' + index : signatures
  }
  return { tools, namespaces, routes, overview }
}

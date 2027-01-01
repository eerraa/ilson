// Local operator UI only.
// Only "discover" starts a server. No step writes to the ilson database.
import { z } from 'zod'
import { formatManifest, serverSpec, httpServerSpec } from './core/catalog.ts'
import { checkCatalogTarget } from './inventory.ts'
import { catalogLabel } from './worker/catalog-program.ts'
import { discoverMcp, selectMcpTools } from './worker/mcp-runtime.ts'
import { listSkillFolders, outsideSkillRoot, prepareSkills, reviewSkills } from './worker/skill-runtime.ts'
import { hash } from './worker/protocol.ts'
import { localMcp } from './local-mcp.ts'
import { importedSource } from './owner-imports.ts'

const target = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{12}$/), label: z.string().regex(catalogLabel),
  replacing: z.boolean().optional() })
const launch = z.union([
  serverSpec.pick({ command: true, args: true, cwd: true, namespace: true, summary: true, isolatedHome:true }),
  httpServerSpec.pick({ http: true, namespace: true, summary: true }),
])
const selection = serverSpec.shape.tools.max(1024)
const schema = z.looseObject({ type: z.literal('object') })
const tool = z.object({
  name: z.string().min(1).max(256), description: z.string().optional(),
  inputSchema: schema, outputSchema: schema.optional(),
})

const skillSource = z.strictObject({ namespace: serverSpec.shape.namespace, root: z.string().min(1).max(256) })
const invalidNamespace = (ns: string) => ns === 'ilson' || ns.includes('__') || ns.endsWith('_')

export type WizardSession = {
  root:string, links:Map<string,string>,
  imported?:{ref:string, toolsDigest:string},
}

class Unreadable extends Error {
  readonly names:string[]
  constructor(names:string[]) { super(); this.names = names }
}

async function skillWizard(step: string, input: unknown, listing?: WizardSession) {
  const { source } = z.object({ source: skillSource }).parse(input)
  if (invalidNamespace(source.namespace)) return { status: 'invalid' }
  if (step === 'skills-list' && listing) {
    listing.root = source.root
    listing.links = new Map()
  }
  const links = listing && listing.root === source.root ? listing.links : undefined
  const names = listSkillFolders(source.root, step === 'skills-list' ? links : undefined)
  if (step === 'skills-list') return { status: names.length ? 'ok' : 'empty-folder', names,
    ...(links?.size && { links:Object.fromEntries(links) }) }
  const { selected } = z.object({ selected: z.array(z.string().min(1).max(256)).min(1).max(1024) }).parse(input)
  if (selected.some(name => !names.includes(name) && !links?.has(name))) return { status: 'skills-changed' }
  const read = async (skills:string[]) => {
    const bundle = await prepareSkills({ ...source, skills }, links)
    return { bundle, previews:reviewSkills(bundle, true, undefined, links) }
  }
  const { bundle, previews } = await read(selected).catch(async error => {
    // Name the skills that cannot be read: one of them must not hide which.
    if (step !== 'skills-review' || error?.code === 'too_large') throw error
    const bad:string[] = []
    for (const name of selected) await read([name]).catch(() => bad.push(name))
    throw bad.length ? new Unreadable(bad) : error
  })
  const manifest = formatManifest({ format: 2, servers: [], bundles: [bundle] })
  const revision = hash(JSON.stringify([manifest.digest, previews]))
  if (step === 'skills-review') return { status: 'ok', ...manifest, previews, revision }
  const check = z.object({ revision: z.string(), file: z.string().regex(/^[a-z]:[\\/].*\.json$/i) }).parse(input)
  if (revision !== check.revision) return { status: 'skills-changed' }
  return { status: outsideSkillRoot(bundle.root, check.file) ? 'ok' : 'inside-root' }
}

export async function wizard(step: string, input: unknown, standalone = false, session?: WizardSession) {
  const { key, label, replacing } = (standalone ? target.extend({ key:z.null() }) : target).parse(input)
  // A local install is independent of a connection. Registration and grant
  // still require a live, eligible connection at preview AND commit.
  const status = key === null ? 'ok' : checkCatalogTarget(key, label, replacing)
  if (status !== 'ok' || step === 'check') return { status }
  if (step === 'skills-list' || step === 'skills-review' || step === 'skills-check') {
    try { return await skillWizard(step, input, session) }
    catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'too_large')
        return { status: 'skills-limit' }
      if (error instanceof Unreadable) return { status: 'invalid-skills', names:error.names }
      return { status: step === 'skills-check' ? 'skills-changed' : step === 'skills-list' ? 'invalid-folder' : 'invalid-skills' }
    }
  }
  // Re-resolve by reference before both discovery and review. A local
  // configuration edit invalidates the approval for the previous launch.
  const pin = z.object({source:z.union([
    z.strictObject({sourceRef:z.string().regex(/^[a-f0-9]{64}$/), namespace:serverSpec.shape.namespace}),
    z.strictObject({localName:z.string().min(1).max(256),revision:z.string().regex(/^[a-f0-9]{64}$/)}),
  ])}).safeParse(input)
  const ref = pin.success ? pin.data.source : undefined
  const token = ref && hash(JSON.stringify(ref))
  let allowed: z.output<typeof selection> | undefined
  let permits: ((name:string)=>boolean) | undefined
  const source = await (async () => {
    if (!ref) return {...z.object({source:launch}).parse(input).source,isolatedHome:true}
    if (!session) return
    if ('sourceRef' in ref) {
      const found = importedSource(ref.sourceRef)
      if (!found) return
      permits = found.allows
      return {...found.source,namespace:ref.namespace}
    }
    const found = await localMcp('source',{name:ref.localName,revision:ref.revision})
    if (found.status !== 'ok' || !('source' in found)) return
    if ('tools' in found && found.tools !== undefined) {
      allowed = selection.parse(found.tools)
      const names = new Set(allowed.map(t=>typeof t === 'string' ? t : t.name))
      permits = name=>names.has(name)
    }
    return z.union([serverSpec.omit({tools:true}),httpServerSpec.omit({tools:true})]).parse(found.source)
  })()
  if (!source) return {status:'source-changed'}
  const ns = source.namespace
  if (invalidNamespace(ns) || !source.summary.trim()) return { status: 'invalid' }
  if (step === 'discover') {
    if (session) session.imported = undefined
    const tools = (await discoverMcp(source)).filter(tool => !permits || permits(tool.name))
    if (!tools.length || tools.some(t => !/^[\p{L}\p{N}_.-]{1,256}$/u.test(t.name)) ||
        new Set(tools.map(t => t.name)).size !== tools.length) return { status: 'invalid-list' }
    if (session && token)
      session.imported = {ref:token, toolsDigest:hash(JSON.stringify(tools))}
    return { status, tools }
  }
  if (step !== 'review') throw new Error('Unknown wizard step')
  const { selected, tools } = z.object({ selected: selection, tools: z.array(tool) }).parse(input)
  if (token && (session?.imported?.ref !== token ||
      session.imported.toolsDigest !== hash(JSON.stringify((input as {tools:unknown}).tools))))
    return { status:'source-changed' }
  const approved = []
  for (const choice of selected) {
    const name = typeof choice === 'string' ? choice : choice.name
    if (permits && !permits(name)) return {status:'invalid-list'}
    // A fixed tool may not be widened to a free-form call during sharing.
    const previous = allowed?.find(t=>typeof t !== 'string' && t.name === name)
    if (previous && typeof choice !== 'string' && JSON.stringify(choice) !== JSON.stringify(previous))
      return {status:'invalid-list'}
    approved.push(previous ?? choice)
  }
  const server = { ...source, tools: approved }
  const entries = await selectMcpTools(server, tools)
  return { status, ...formatManifest({ format: 1, servers: [{ source: server, entries }], bundles: [] }) }
}

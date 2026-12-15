// Local operator UI only. The command line contains only the step name.
// Only "discover" starts a server. No step writes to the ilson database.
import { z } from 'zod'
import { formatManifest, serverSpec, httpServerSpec } from './catalog.ts'
import { checkCatalogTarget } from './inventory.ts'
import { catalogLabel } from './worker/catalog-program.ts'
import { discoverMcp, selectMcpTools } from './worker/mcp-runtime.ts'
import { listSkillFolders, outsideSkillRoot, prepareSkills, reviewSkills } from './worker/skill-runtime.ts'
import { hash } from './worker/protocol.ts'

const target = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{12}$/), label: z.string().regex(catalogLabel),
  replacing: z.boolean().optional() })
const launch = z.union([
  serverSpec.pick({ command: true, args: true, cwd: true, namespace: true, summary: true }),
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

async function skillWizard(step: string, input: unknown) {
  const { source } = z.object({ source: skillSource }).parse(input)
  if (invalidNamespace(source.namespace)) return { status: 'invalid' }
  const names = listSkillFolders(source.root)
  if (step === 'skills-list') return { status: names.length ? 'ok' : 'empty-folder', names }
  const { selected } = z.object({ selected: z.array(z.string().min(1).max(256)).min(1).max(1024) }).parse(input)
  if (selected.some(name => !names.includes(name))) return { status: 'skills-changed' }
  const bundle = await prepareSkills({ ...source, skills: selected })
  const previews = reviewSkills(bundle, true)
  const manifest = formatManifest({ format: 2, servers: [], bundles: [bundle] })
  const revision = hash(JSON.stringify([manifest.digest, previews]))
  if (step === 'skills-review') return { status: 'ok', ...manifest, previews, revision }
  const check = z.object({ revision: z.string(), file: z.string().regex(/^[a-z]:[\\/].*\.json$/i) }).parse(input)
  if (revision !== check.revision) return { status: 'skills-changed' }
  return { status: outsideSkillRoot(bundle.root, check.file) ? 'ok' : 'inside-root' }
}

export async function wizard(step: string, input: unknown) {
  const { key, label, replacing } = target.parse(input)
  const status = checkCatalogTarget(key, label, replacing)
  if (status !== 'ok' || step === 'check') return { status }
  if (step === 'skills-list' || step === 'skills-review' || step === 'skills-check') {
    try { return await skillWizard(step, input) }
    catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'too_large')
        return { status: 'skills-limit' }
      return { status: step === 'skills-check' ? 'skills-changed' : 'invalid-skills' }
    }
  }
  const source = { ...z.object({ source: launch }).parse(input).source, isolatedHome: true }
  const ns = source.namespace
  if (invalidNamespace(ns) || !source.summary.trim()) return { status: 'invalid' }
  if (step === 'discover') {
    const tools = await discoverMcp(source)
    if (!tools.length || tools.some(t => !/^[\p{L}\p{N}_.-]{1,256}$/u.test(t.name)) ||
        new Set(tools.map(t => t.name)).size !== tools.length) return { status: 'invalid-list' }
    return { status, tools }
  }
  if (step !== 'review') throw new Error('Unknown wizard step')
  const { selected, tools } = z.object({ selected: selection, tools: z.array(tool) }).parse(input)
  const server = { ...source, tools: selected }
  const entries = await selectMcpTools(server, tools)
  return { status, ...formatManifest({ format: 1, servers: [{ source: server, entries }], bundles: [] }) }
}

if (import.meta.main) {
  try {
    let text = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      text += chunk
      if (text.length > 16 * 1024 * 1024) throw new Error()
    }
    console.log(JSON.stringify(await wizard(process.argv[2] ?? '', JSON.parse(text))))
  } catch {
    console.error('Catalog wizard failed')
    process.exitCode = 1
  }
}

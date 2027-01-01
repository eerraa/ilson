import { lstatSync, readFileSync } from 'node:fs'
import { bridge, isCatalogProgram } from './catalog-program.ts'
import { buildCatalog } from './catalog-discovery.ts'
import { publicEntry } from './mcp-runtime.ts'
import type { CatalogEntry, ServerSource } from './catalog-types.ts'
import type { SkillBundle } from './skill-runtime.ts'
import { fail, hash, size, type Config } from './protocol.ts'

// A PC setting may have no reviewed schema yet. Only these server-owned
// descriptors use on-demand discovery. Pinned manual catalogs stay unchanged.
export type LiveTools = { list:string, invoke?:string }
export type Manifest = {
  format: 1 | 2
  servers: { source: ServerSource, entries: CatalogEntry[], live?: LiveTools }[]
  bundles: SkillBundle[]
}
export type Route = { entry: CatalogEntry, program: string }
export { bridge }
export const maxManifest = 4 * 1024 * 1024

export function entriesOf(manifest: Manifest): CatalogEntry[] {
  const result: CatalogEntry[] = []
  const seen = new Set<string>()
  validateFormat(manifest)
  for (const group of [...manifest.servers, ...manifest.bundles]) {
    const ns = group.entries[0]?.namespace
    if (!ns || seen.has(ns) || group.entries.some(e => e.namespace !== ns)) {
      throw new Error('Expected one distinct namespace per catalog source')
    }
    seen.add(ns)
    if ('source' in group) result.push(...group.entries.map(entry =>
      group.live && (entry.name===group.live.list || entry.name===group.live.invoke)
        ? {...entry, reuse:group.source.reuse ? true as const : undefined, png:group.source.png ? true as const : undefined}
        : publicEntry(group.source, entry)))
    else for (const entry of group.entries) result.push({ ...entry, skill: true })
  }
  if (!result.length || result.length > 1024) throw new Error('Expected 1 to 1024 catalog entries')
  return result
}

// Older workers must reject pinned catalogs instead of serving a live directory.
export function validateFormat(manifest: Manifest) {
  if (manifest.format === 1) return
  if (manifest.format !== 2 || manifest.servers.length || !manifest.bundles.length)
    throw new Error('Unsupported catalog version')
  for (const bundle of manifest.bundles) for (const skill of bundle.skills) {
    const pin = skill.snapshot
    if (!pin || !/^[a-f0-9]{64}$/.test(pin.sha256) || !Array.isArray(pin.mcp) ||
        !Array.isArray(pin.files) || pin.files.some(f => !/^[a-f0-9]{64}$/.test(f.version)))
      throw new Error('Expected a pinned skill')
  }
}

// A grant pins the entire reviewed snapshot through its fixed program arguments.
// The file is local administrator input. Expose only declarations to the VM.
export function readManifest(path: string, digest: string): Manifest {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > maxManifest) throw new Error('Invalid catalog file')
  const bytes = readFileSync(path)
  if (hash(bytes) !== digest) throw new Error('Catalog digest changed')
  return JSON.parse(bytes.toString('utf8'))
}

// With `unusable`, a catalog that is not the approved file any more is named there, and only its own tools are missing.
export function grantedRoutes(config: Pick<Config, 'programs' | 'commands'>, unusable?: string[]): Route[] {
  const routes: Route[] = []
  if (config.commands === 'none') return routes
  try {
    const namespaces = new Set<string>()
    let bytes = 0
    for (const program of config.programs) {
      const { name, path, args } = program
      if (!name.startsWith('catalog-') || args[0] !== bridge || path !== process.execPath) continue
      if (!isCatalogProgram(program)) throw new Error('Invalid catalog binding')
      let entries
      try { entries = entriesOf(readManifest(args[1]!, args[2]!)) } catch (e) {
        if (!unusable) throw e
        unusable.push(name.slice('catalog-'.length))
        continue
      }
      bytes += size(entries)
      if (bytes > maxManifest || entries.length + routes.length > 1024) throw new Error('Catalog too large')
      const owners = new Set(entries.map(e => e.namespace))
      for (const ns of owners) {
        if (namespaces.has(ns)) throw new Error('Ambiguous namespace')
        namespaces.add(ns)
      }
      for (const entry of entries) routes.push({ entry, program: name })
    }
    if (routes.length) buildCatalog([], routes.map(r => r.entry), '')
    return routes
  } catch {
    fail('invalid', 'Cannot load the approved catalog. Check its digest, namespaces and limits.')
  }
}

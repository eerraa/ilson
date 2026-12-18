import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { Config } from './protocol.ts'
import { volumeRoot, walk } from './paths.ts'

export function guidanceBase(roots: string[], path: string) {
  let base = ''
  for (const root of roots) {
    if (root.length > base.length &&
        (path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))) base = root
  }
  return base
}

// Inspect only the successful tool's location, never every match from a recursive search.
// Don't climb past a repository, the innermost project, or into an implicit drive root.
export function discoverGuidance(config: Config, tool: string, args: Record<string, unknown>) {
  if (!config.guidanceRoots || tool === 'pc_code' || tool === 'pc_job') return
  const target = (tool === 'pc_exec' ? args.cwd : args.path) ?? '.'
  if (typeof target !== 'string') return
  const entry = walk(config, target)
  const path = realpathSync.native(entry.path)
  let dir = entry.stat.isDirectory() ? path : dirname(path)
  const base = guidanceBase(config.guidanceRoots, dir)
  if (!base) return
  for (;;) {
    const file = join(dir, 'AGENTS.md')
    if (!volumeRoot(dir) && file.length <= 1024 && lstatSync(file, {throwIfNoEntry:false})) {
      const checked = walk(config, file)
      if (checked.stat.isFile() && checked.stat.size <= 8192n) return file
      return
    }
    if (dir === base || volumeRoot(dir) || lstatSync(join(dir, '.git'), {throwIfNoEntry:false})) return
    dir = dirname(dir)
  }
}

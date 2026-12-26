import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { Config } from './protocol.ts'
import { searchTarget, volumeRoot, walk } from './paths.ts'

// The largest AGENTS.md that is served, and how many files one call can bring up.
export const guidanceBytes = 32 * 1024
export const guidanceCount = 16

export function guidanceBase(roots: string[], path: string) {
  let base = ''
  for (const root of roots) {
    if (root.length > base.length &&
        (path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))) base = root
  }
  return base
}

// Linked, protected and too large files are left out, each on its own.
function served(config: Config, file: string) {
  try {
    const { stat } = walk(config, file)
    return stat.isFile() && stat.size <= guidanceBytes
  } catch { return false }
}

// Every AGENTS.md that applies to the successful tool's location, top folder first: never those of all matches of a
// recursive search. Don't climb past a repository, the innermost project, or into an implicit drive root.
export function discoverGuidance(config: Config, tool: string, args: Record<string, unknown>) {
  const files: string[] = []
  if (!config.guidanceRoots || tool === 'pc_code' || tool === 'pc_job') return files
  const target = (tool === 'pc_exec' ? args.cwd : args.path) ?? '.'
  if (typeof target !== 'string') return files
  const entry = walk(config, tool === 'pc_grep' || tool === 'pc_glob' ? searchTarget(target) : target)
  const path = realpathSync.native(entry.path)
  let dir = entry.stat.isDirectory() ? path : dirname(path)
  const base = guidanceBase(config.guidanceRoots, dir)
  if (!base) return files
  for (;; dir = dirname(dir)) {
    const file = join(dir, 'AGENTS.md')
    if (!volumeRoot(dir) && file.length <= 1024 && lstatSync(file, {throwIfNoEntry:false}) && served(config, file)) files.unshift(file)
    if (dir === base || volumeRoot(dir) || lstatSync(join(dir, '.git'), {throwIfNoEntry:false})) return files
  }
}

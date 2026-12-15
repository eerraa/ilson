import { execFileSync } from 'node:child_process'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import { fail } from './protocol.ts'
import type { Config } from './protocol.ts'

export const tempPrefix = '.ilson-tmp-'
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
export function parts(path: string) {
  if (path === '.') return []
  const items = path.split(/[\\/]/)
  if (items.some(s => !s || /[<>:"|?*\x00-\x1f]|[. ]$/.test(s) || device.test(s) ||
      s.toLowerCase().startsWith(tempPrefix))) fail('refused_path', 'Invalid path component')
  return items
}

export function identity(stat: BigIntStats) {
  return { dev: String(stat.dev), ino: String(stat.ino) }
}
function check(stat: BigIntStats, expected?: Config['rootId']) {
  if (!(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n)) ||
      (expected && (String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino))) {
    fail('refused_path', 'Link, special file or changed identity')
  }
  return stat
}

export function checkedOpen(path: string, stat: BigIntStats) {
  const fd = openSync(path, 'r')
  try {
    check(fstatSync(fd, { bigint: true }), identity(stat))
    return fd
  } catch (e) {
    closeSync(fd)
    throw e
  }
}

function directory(path: string, expected?: Config['rootId']) {
  const stat = check(lstatSync(path, { bigint: true }), expected)
  if (!stat.isDirectory()) fail('refused_path', 'Expected a directory')
  closeSync(checkedOpen(path, stat))
  return stat
}

// Check each ancestor too. A mounted volume or junction below the drive invalidates the drive probe.
function checkChain(path: string, other?: BigIntStats) {
  for (;;) {
    const dir = directory(path)
    if (other && dir.dev === other.dev && dir.ino === other.ino) fail('refused_path', 'Root and state overlap')
    if (dirname(path) === path) break
    path = dirname(path)
  }
}

export function verify(config: Config) {
  const { root, rootId, stateDir, launcher } = config
  if (![root, stateDir, launcher].every(p => /^[A-Za-z]:[\\/]/.test(p))) {
    fail('refused_path', 'Local absolute paths required')
  }
  const volume = execFileSync(launcher, [
    join(process.env.SystemRoot!, 'System32', 'cscript.exe'), '//nologo',
    join(import.meta.dirname, 'volume.js'), parse(root).root.slice(0, 2),
  ], { timeout: 5000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (volume.trim() !== 'local NTFS') fail('unsupported', 'Local NTFS required')
  const stat = directory(root, rootId)
  if (stat.dev !== directory(parse(root).root).dev) fail('unsupported', 'Mounted volume')
  checkChain(resolve(root))
  const canonical = realpathSync.native(root)
  if (parse(canonical).root.toLowerCase() !== parse(root).root.toLowerCase()) {
    fail('refused_path', 'Redirected drive')
  }
  let parent = resolve(stateDir)
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (dirname(parent) === parent) fail('refused_path', 'Missing state volume')
    parent = dirname(parent)
  }
  checkChain(parent, stat)
  mkdirSync(stateDir, { recursive: true })
  checkChain(resolve(stateDir), stat)
  checkChain(resolve(root), directory(stateDir))
}

// This guards a stationary tree. Node cannot prevent a replacement between lstat and open.
export function walk(config: Config, relative: string, mode: 'existing' | 'ancestor' | 'mkdir' = 'existing',
                     created?: string[]) {
  let path = config.root
  let stat = directory(path, config.rootId)
  const names = parts(relative)
  for (const [i, name] of names.entries()) {
    const next = join(path, name)
    let found = lstatSync(next, { bigint: true, throwIfNoEntry: false })
    if (!found) {
      if (mode === 'ancestor') break
      if (mode !== 'mkdir') fail('not_found', 'Path does not exist')
      mkdirSync(next)
      created?.push(names.slice(0, i + 1).join('/'))
      found = lstatSync(next, { bigint: true })
    }
    stat = check(found)
    if ((i < names.length - 1 || mode !== 'existing') && !stat.isDirectory()) {
      fail('refused_path', 'Expected a directory')
    }
    closeSync(checkedOpen(next, stat))
    path = next
  }
  return { path, stat }
}

export const directoryLimit = 20_000
export function entries(path: string) {
  const dir = opendirSync(path)
  const names: string[] = []
  try {
    for (let entry; (entry = dir.readSync());) {
      if (names.length >= directoryLimit) fail('too_large', 'Directory exceeds 20000 entries')
      names.push(entry.name)
    }
  } finally {
    dir.closeSync()
  }
  return names.sort()
}

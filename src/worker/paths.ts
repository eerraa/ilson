import { execFileSync } from 'node:child_process'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import { fail } from './protocol.ts'
import type { Config } from './protocol.ts'

// Each refusal names the way that stays open. Agents took this one for "adding a skill needs a permission".
const PROTECTED = 'Protected folder: it holds Ilson, a program Ilson runs, or files the owner protects. Work outside it. ' +
  'To add a skill or MCP server to Ilson, use its command instead, run in its program folder: .\\node.exe src/setup.ts --help'
export const tempPrefix = '.ilson-tmp-'
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
export function parts(path: string) {
  if (path === '.') return []
  const items = path.split(/[\\/]/)
  if (items.length > 1 && items.includes('.')) fail('refused_path', 'Invalid path component ".". Leave it out')
  if (items.includes('..')) fail('refused_path', 'Invalid path component "..". Give the path from the root, without it')
  if (items.some(s => !s || /[<>:"|?*\x00-\x1f]|[. ]$/.test(s) || device.test(s) ||
      s.toLowerCase().startsWith(tempPrefix))) fail('refused_path', 'Invalid path component')
  return items
}

// Reads and searches accept a single final separator to mean "this must be a folder".
// Use its lookup spelling for path checks, not for cursor or approval keys.
export function folderTarget(path: string) {
  if (!/[\\/]$/.test(path) || /^[A-Za-z]:[\\/]$/.test(path)) return path
  const named = path.slice(0, -1)
  if (!named || /[\\/]$/.test(named)) fail('refused_path', 'Invalid path component')
  if (named === '.') fail('refused_path', 'Use "." for root')
  return named
}

export function identity(stat: BigIntStats) {
  return { dev: String(stat.dev), ino: String(stat.ino) }
}
function check(stat: BigIntStats, expected?: Config['rootId']) {
  if (stat.isFile() && stat.nlink > 1n) fail('refused_path',
    'Hard link: this file has more than one name, so the file tools leave it alone. Read or copy it with a command')
  if (!(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n)) ||
      (expected && (String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino))) {
    fail('refused_path', 'Link, special file or changed identity. For a link use the path it leads to')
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

type Box = Pick<Config, 'root' | 'rootId' | 'exclusions'>
// A box may carry the policy roots of an opt-in worker. Without them only relative paths exist.
type Scope = Box & Pick<Config, 'policyRoots'>
type Guard = { ids: Set<string>, paths: Set<string> }
const guards = new WeakMap<object, Guard>()
const spelling = (path: string) => resolve(path).toUpperCase()

// A drive root, or any other volume root, holds Ilson's own folders. It is served only with a list of
// protected folders, even an empty one, from the grant check.
export function volumeRoot(path: string) {
  const full = resolve(path)
  return full === parse(full).root
}

function guardOf(config: Box) {
  const list = config.exclusions
  if (!list) {
    if (volumeRoot(config.root)) fail('refused_path', 'Drive root without protected folders')
    return
  }
  if (!list.length) return
  let guard = guards.get(list)
  if (!guard) {
    guard = { ids: new Set(), paths: new Set() }
    for (const { path, dev, ino } of list) {
      guard.paths.add(spelling(path))
      if (dev !== null && ino !== null) guard.ids.add(dev + ':' + ino)
    }
    guards.set(list, guard)
  }
  return guard
}

// By name first, so a missing protected folder is never created. Then by file id, and by the long canonical
// path, which also covers short names and other spellings of a folder created after the check.
function excluded(guard: Guard, path: string, stat?: BigIntStats) {
  if (guard.paths.has(spelling(path))) return true
  if (!stat) return false
  if (guard.ids.has(stat.dev + ':' + stat.ino)) return true
  return stat.isDirectory() && guard.paths.has(spelling(realpathSync.native(path)))
}

// Check each ancestor too. A mounted volume or junction below the drive invalidates the drive probe.
// State may sit below the root only inside a protected folder, which the worker never serves.
function checkChain(path: string, other?: BigIntStats, guard?: Guard) {
  let shielded = false
  for (;;) {
    const dir = directory(path)
    shielded ||= !!guard && excluded(guard, path, dir)
    if (other && !shielded && dir.dev === other.dev && dir.ino === other.ino) fail('refused_path', 'Root and state overlap')
    if (dirname(path) === path) break
    path = dirname(path)
  }
}

function checkRoot(root: string, guard?: Guard) {
  if (!guard) return
  for (let path = resolve(root); ; path = dirname(path)) {
    if (excluded(guard, path, directory(path))) fail('refused_path', PROTECTED)
    if (dirname(path) === path) break
  }
}

// Folders the worker knows itself, added for a volume root in case the grant check missed one.
function ownFolders(config: Config) {
  const folders = [config.stateDir, dirname(config.launcher), dirname(process.execPath),
    ...Object.values(config.shells).flatMap(s => s ? [dirname(s)] : []),
    ...config.programs.map(p => dirname(p.path))]
  return folders.map(folder => {
    try {
      const path = realpathSync.native(folder)
      return { path, ...identity(lstatSync(path, { bigint: true })) }
    } catch {
      return { path: resolve(folder), dev: null, ino: null }
    }
  })
}

function localNtfs(launcher: string, root: string) {
  const volume = execFileSync(launcher, [
    join(process.env.SystemRoot!, 'System32', 'cscript.exe'), '//nologo',
    join(import.meta.dirname, 'volume.js'), parse(root).root.slice(0, 2),
  ], { timeout: 5000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (volume.trim() !== 'local NTFS') fail('unsupported', 'Local NTFS required')
}

export function verify(config: Config) {
  const { root, rootId, stateDir, launcher } = config
  if (![root, stateDir, launcher].every(p => /^[A-Za-z]:[\\/]/.test(p))) {
    fail('refused_path', 'Local absolute paths required')
  }
  localNtfs(launcher, root)
  const stat = directory(root, rootId)
  if (stat.dev !== directory(parse(root).root).dev) fail('unsupported', 'Mounted volume')
  checkChain(resolve(root))
  const canonical = realpathSync.native(root)
  if (parse(canonical).root.toLowerCase() !== parse(root).root.toLowerCase()) {
    fail('refused_path', 'Redirected drive')
  }
  const guard = guardOf(config)
  checkRoot(root, guard)
  let parent = resolve(stateDir)
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (dirname(parent) === parent) fail('refused_path', 'Missing state volume')
    parent = dirname(parent)
  }
  checkChain(parent, stat, guard)
  mkdirSync(stateDir, { recursive: true })
  checkChain(resolve(stateDir), stat, guard)
  checkChain(resolve(root), directory(stateDir))
  if (volumeRoot(root)) {
    const exclusions = [...config.exclusions!, ...ownFolders(config)]
    checkRoot(root, guardOf({ ...config, exclusions }))
    config.exclusions = exclusions
  }
  if (config.policyRoots) verifyPolicyRoots(config)
}

// Additional roots of an opt-in policy worker. Each is held to the primary root's checks and more:
// an exact long canonical spelling, its own verified local NTFS drive, a pinned identity, no link or
// mount in its chain, no overlap with worker state, and protected folders even below an ordinary folder.
function verifyPolicyRoots(config: Config) {
  const drives = new Set([parse(resolve(config.root)).root.toUpperCase()])
  const state = directory(config.stateDir)
  const own = ownFolders(config)
  for (const box of config.policyRoots!) {
    const { root, rootId } = box
    if (!drivePath.test(root) || (root.length > 3 && !parts(root.slice(3)).length)) fail('refused_path', 'Local absolute paths required')
    const drive = parse(resolve(root)).root.toUpperCase()
    if (!drives.has(drive)) {
      localNtfs(config.launcher, root)
      drives.add(drive)
    }
    const stat = directory(root, rootId)
    if (stat.dev !== directory(parse(root).root).dev) fail('unsupported', 'Mounted volume')
    checkChain(resolve(root))
    if (driveCase(realpathSync.native(root)) !== driveCase(resolve(root))) fail('refused_path', 'Redirected or noncanonical root')
    const guard = guardOf(box)
    checkRoot(root, guard)
    checkChain(resolve(config.stateDir), stat, guard)
    checkChain(resolve(root), state)
    box.exclusions = [...box.exclusions, ...own]
  }
  // Nested or overlapping roots share every protected folder, so a path is never served with fewer
  // exclusions through one root than through another, and no root lies inside another's protected folder.
  const boxes: Box[] = [config, ...config.policyRoots!]
  const union = boxes.flatMap(b => b.exclusions ?? [])
  for (const box of boxes) {
    box.exclusions = union
    checkRoot(box.root, guardOf(box))
  }
}

export const drivePath = /^[A-Za-z]:[\\/]/
// Only the drive letter is folded. NTFS can hold folders whose names differ only in case.
const driveCase = (path: string) => path[0]!.toUpperCase() + path.slice(1)
const rootNames = (root: string) => resolve(root).slice(3).split('\\').filter(Boolean)

// A parent-only walk keeps the original depth for recovery instructions.
export type Place = { box: Box, names: string[], absolute: boolean, requestedDepth?: number }

// A relative path names the primary root as before. A Windows absolute path is accepted only by a
// worker with policy roots, and only inside one of them. It is then walked from that root's own
// pinned folder: the caller's spelling of the root part is never opened, and must equal the root's
// canonical spelling except for the drive letter. Nested roots resolve to the outermost, so ignore rules
// and relative names agree with the enclosing root.
export function locate(config: Scope, path: string): Place {
  if (!drivePath.test(path)) return { box: config, names: parts(path), absolute: false }
  if (!config.policyRoots) fail('refused_path', 'Relative path required')
  const rest = path.slice(3)
  if (rest === '.') fail('refused_path', 'Invalid path component ".". Leave it out')
  const names = rest ? parts(rest) : []
  const drive = path[0]!.toUpperCase()
  let found: { box: Box, depth: number } | undefined
  for (const box of [config, ...config.policyRoots]) {
    const full = resolve(box.root)
    if (full[0]!.toUpperCase() !== drive) continue
    const prefix = rootNames(full)
    if (prefix.length > names.length || !prefix.every((name, i) => name === names[i])) continue
    if (!found || prefix.length < found.depth) found = { box, depth: prefix.length }
  }
  if (!found) fail('refused_path', 'Outside the authorized folders')
  return { box: found.box, names: names.slice(found.depth), absolute: true }
}

// Absolute spelling under the root's own canonical name, with Windows separators.
export function absoluteName(box: Box, names: string[]) {
  return join(resolve(box.root), ...names)
}

// The fingerprint key of a file operation. Without policy roots this is exactly the old relative key,
// so existing journal rows still replay. Absolute paths become the selected root's spelling plus the
// validated names, so the drive letter case and separators do not create a different effect.
export function operationPath(config: Scope, path: string) {
  if (!config.policyRoots || !drivePath.test(path)) return parts(path).join('/')
  const place = locate(config, path)
  return absoluteName(place.box, place.names).replaceAll('\\', '/')
}

// This guards a stationary tree. Node cannot prevent a replacement between lstat and open.
export function walk(config: Scope, path: string, mode: 'existing' | 'ancestor' | 'mkdir' = 'existing',
                     created?: string[]) {
  return walkPlace(locate(config, path), mode, created)
}

function admit(guard: Guard | undefined, path: string, found: BigIntStats) {
  const stat = check(found)
  if (guard && excluded(guard, path, stat)) fail('refused_path', PROTECTED)
  return stat
}

export type Found = { path: string, stat: BigIntStats }
// One entry of a folder that walk() returned, by the same rules. Instead of opening every ancestor again it
// checks that the folder's path still leads to the same folder: a replaced or redirected ancestor changes that.
export function entry(box: Box, folder: Found, name: string): Found {
  const guard = guardOf(box), path = join(folder.path, ...parts(name))
  check(lstatSync(folder.path, { bigint: true }), identity(folder.stat))
  if (guard && excluded(guard, path)) fail('refused_path', PROTECTED)
  const found = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!found) fail('not_found', 'Path does not exist')
  return { path, stat: admit(guard, path, found) }
}

export function walkPlace({ box, names, absolute, requestedDepth = names.length }: Place, mode: 'existing' | 'ancestor' | 'mkdir' = 'existing',
                          created?: string[]) {
  const guard = guardOf(box)
  let path = box.root
  let stat = directory(path, box.rootId)
  let complete = true
  for (const [i, name] of names.entries()) {
    const next = join(path, name)
    if (guard && excluded(guard, next)) fail('refused_path', PROTECTED)
    let found = lstatSync(next, { bigint: true, throwIfNoEntry: false })
    if (!found) {
      if (mode === 'ancestor') {
        complete = false
        break
      }
      if (mode !== 'mkdir') {
        const remaining = requestedDepth - i
        const next = !absolute && i === 0 ? 'pc_read({path:"."})' : remaining === 1 ? 'pc_read on the parent folder' :
          'pc_read after dropping the last ' + remaining + ' path components'
        fail('not_found', 'Path does not exist. Use ' + next)
      }
      mkdirSync(next)
      const made = names.slice(0, i + 1)
      created?.push(absolute ? absoluteName(box, made) : made.join('/'))
      found = lstatSync(next, { bigint: true })
    }
    stat = admit(guard, next, found)
    if ((i < names.length - 1 || mode !== 'existing') && !stat.isDirectory()) {
      fail('refused_path', 'Expected a directory')
    }
    closeSync(checkedOpen(next, stat))
    path = next
  }
  return { path, stat, complete }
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

import { loadBytes } from './files.ts'
import { absoluteName, drivePath, locate, walk } from './paths.ts'
import { fail, failure, hash } from './protocol.ts'
import { filesUnder } from './search.ts'
import type { Call, Config } from './protocol.ts'
import type { Journal } from './journal.ts'

// Evidence for explicitly named files only. This is not a lock or a filesystem snapshot.
// Compare identity and write/change times too: a generator may edit then restore identical bytes.
// Only producer records are shared during a synchronous page. Never memoize file
// contents or a comparison: even two references to the same path can change.
type Budget = { bytes: number, producers?: Map<string, Tracked[]> }
export const sampleBudget = (): Budget => ({ bytes: 16 * 1024 * 1024 })
type State = 'match' | 'changed' | 'unknown'
type Warning = 'changed' | 'unknown'
// A folder stands for the files in it: their names, versions and stamps in one.
type Sample = { path: string, version: string, stamp: string, folder?: true, producer?: string, warning?: Warning }
// The note of an ended command says why a state is unknown.
export type Tracked = ((Sample & { state: State }) | { path: string, state: 'unknown', version?: never, stamp?: never, folder?: never }) & { note?: string }

function stamp({ stat }: ReturnType<typeof walk>) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function charge(config: Config, path: string, remaining: Budget) {
  const file = walk(config, path)
  const bytes = file.stat.isFile() ? Number(file.stat.size) : 0
  if (bytes > remaining.bytes) fail('too_large', 'Over the 16 MiB compared at once')
  remaining.bytes -= bytes
  return file
}

const folderFiles = 2000
function sample(config: Config, path: string, remaining: Budget, call?: Call): Sample {
  if (!walk(config, path).stat.isDirectory()) return sampleFile(config, path, remaining)
  const files: Sample[] = []
  for (const name of filesUnder(config, path, call)) {
    if (files.length === folderFiles) fail('too_large', 'Folder holds more than ' + folderFiles + ' files. Name a smaller folder or the files')
    try { files.push(sampleFile(config, name, remaining)) }
    catch (e) { throw { ...failure(e), message: name + ': ' + failure(e).message } }
  }
  // Never the version of a file, whatever is in it.
  const all = (key: 'version' | 'stamp') => hash('folder\0' + JSON.stringify(files.map(f => [f.path, f[key]])))
  return { path, version: all('version'), stamp: all('stamp'), folder: true }
}

function sampleFile(config: Config, path: string, remaining: Budget): Sample {
  const limit = remaining.bytes
  const file = charge(config, path, remaining)
  // Any bytes count: a picture, a table or a file in another encoding is an input like the source.
  const { version } = loadBytes(file, limit)
  const before = stamp(file)
  if (before !== stamp(walk(config, path))) fail('changed', 'Tracked input changed while reading')
  return { path, version, stamp: before }
}

// The producer check and the end/review checks all require the same bytes and file identity.
function sameSnapshot(a: Sample | Tracked, b: Sample) {
  return a.version === b.version && a.stamp === b.stamp
}

function pathKey(config: Config, path: string) {
  try {
    const place = locate(config, path)
    return absoluteName(place.box, place.names).toUpperCase()
  } catch { return path.replaceAll('\\', '/').toLowerCase() }
}

export function staleJobs(config: Config, path: string, version: string, journal: Journal) {
  const target = pathKey(config, path)
  const seen = new Set<string>()
  const stale: string[] = []
  const remaining = sampleBudget()
  const inside = (folder: string) => target.startsWith(folder) && /^[\\/]/.test(target.slice(folder.length))
  // Each folder is read once for this edit; its version also stands for the name it was given. One that cannot be compared says nothing here: only a certain change is named.
  const folders = new Map<string, string | undefined>()
  function changed(folder: Tracked) {
    const { path } = folder
    if (!folders.has(path)) {
      try { folders.set(path, sample(config, path, remaining).version) } catch { folders.set(path, undefined) }
    }
    const now = folders.get(path)
    return now !== undefined && now !== folder.version
  }
  for (const row of journal.recentPassingTracked()) {
    const files = JSON.parse(row.tracked) as Tracked[]
    // A folder and one inside it can both be named, and need not hold the same files.
    const hits = files.filter(f => pathKey(config, f.path) === target || f.folder && inside(pathKey(config, f.path).replace(/[\\/]$/, '')))
    if (!hits.length) continue
    const sig = (row.produced ? 'build:' : 'check:') + files.map(f => pathKey(config, f.path)).sort().join('\0')
    if (seen.has(sig)) continue
    seen.add(sig)
    if (hits.every(f => f.state === 'match' && (f.folder ? !changed(f) : f.version === version))) continue
    stale.push(row.op)
    if (stale.length === 4) break
  }
  return stale.length ? stale : undefined
}

// Paths start at the root. One that is not there but is there from cwd was meant so.
function fromFolder(config: Config, path: string, cwd: string) {
  if (cwd === '.' || drivePath.test(path)) return
  const there = cwd.replace(/[\\/]$/, '') + (drivePath.test(cwd) ? '\\' : '/') + path
  try { walk(config, path) }
  catch (e) {
    if (failure(e).code !== 'not_found') return
    try { walk(config, there); return there } catch { return }
  }
}

export function trackInputs(config: Config, paths: string[], call: Call, journal: Journal, cwd = '.') {
  const remaining = sampleBudget()
  const inputs = paths.map(path => {
    call.check()
    try { return sample(config, fromFolder(config, path, cwd) ?? path, remaining, call) }
    catch (e) {
      const { message, ...rest } = failure(e)
      const how = rest.code === 'not_found' ? '. In track name files and folders by absolute path, from the root or from cwd' : ''
      throw { ...rest, message: path + ': ' + message + how }
    }
  })
  // Bind each input to the most recent declared writer at launch, never to a
  // later rebuild. Missing history is not evidence of freshness.
  // A relative and an absolute spelling of the same file name the same producer output.
  for (const row of journal.recentBuilds()) {
    const files = JSON.parse(row.produced) as Tracked[]
    let success: boolean | undefined
    for (const input of inputs) {
      if (input.producer) continue
      const wanted = pathKey(config, input.path)
      const output = files.find(f => pathKey(config, f.path) === wanted)
      if (!output) continue
      input.producer = row.job
      if (output.state === 'match') success ??= !!row.outcome && JSON.parse(row.outcome).code === 0
      if (output.state !== 'match' || !success) input.warning = 'unknown'
      else if (!sameSnapshot(output, input)) input.warning = 'changed'
    }
  }
  const warning = buildWarning(config, inputs, journal, sampleBudget())
  if (warning) inputs.find(f => f.producer)!.warning = warning
  return inputs
}

// One dependency level. Do not transitively traverse previous jobs or
// reinterpret a failed test as a stale build. The exit code is independent.
function buildWarning(config: Config, files: (Sample | Tracked)[], journal: Journal, budget: Budget) {
  const seen = new Set<string>()
  let warning: Warning | undefined
  for (const file of files) {
    if (!('producer' in file)) continue
    if (file.warning === 'changed') return 'changed'
    if (file.warning) warning = 'unknown'
    if (!file.producer || seen.has(file.producer)) continue
    seen.add(file.producer)
    let sources = budget.producers?.get(file.producer)
    if (!sources) {
      const row = journal.get('job', file.producer)
      if (!row?.tracked) { warning = 'unknown'; continue }
      sources = JSON.parse(row.tracked) as Tracked[]
      budget.producers?.set(file.producer, sources)
    }
    let changed = false
    for (const source of sources) {
      const needsSample = !('state' in source) || source.state === 'match'
      if (changed) {
        // Keep charging this producer's eligible files to the shared page
        // budget. Their contents can no longer change this warning.
        if (needsSample) {
          try { charge(config, source.path, budget) } catch { /* Unavailable paths cost nothing. */ }
        }
        continue
      }
      const { state } = needsSample ? current(config, source, budget) : source
      if (state === 'changed') changed = true
      else if (state !== 'match') warning = 'unknown'
    }
    if (changed) return 'changed'
  }
  return warning
}

// A build may create a missing file. Unchanged old output is not evidence
// of a fresh build, even if the process exits successfully.
// A path that is found only from cwd, now or after the build, was meant so.
export function beforeBuild(config: Config, paths: string[], call: Call, cwd = '.') {
  return paths.map(name => {
    call.check()
    const path = fromFolder(config, name, cwd) ?? name
    try {
      const file = walk(config, path)
      if (!file.stat.isFile()) fail('invalid', 'Expected a build output file')
      return { path, before: stamp(file) }
    } catch (error) {
      if (failure(error).code !== 'not_found') throw error
      return { path, before: null, cwd }
    }
  })
}

export function afterBuild(config: Config, outputs: ReturnType<typeof beforeBuild>): Tracked[] {
  const remaining = sampleBudget()
  return outputs.map(({ path: name, before, cwd = '.' }) => {
    const path = fromFolder(config, name, cwd) ?? name
    try {
      const now = sampleFile(config, path, remaining)
      return now.stamp === before ? { ...now, state: 'unknown', note: 'The command did not change it' } : { ...now, state: 'match' }
    } catch (e) { return { path, ...unknown(e) } }
  })
}

export function savedState(config: Config, path: string, version: unknown, remaining: { bytes: number }): State {
  if (!version) return 'unknown'
  try { return sample(config, path, remaining).version === version ? 'match' : 'changed' }
  catch { return 'unknown' }
}

function unknown(e: unknown) {
  const { code, message } = failure(e)
  return { state: 'unknown' as const, note: code === 'not_found' ? 'Does not exist' : message }
}
function current(config: Config, input: Sample | Tracked, remaining: Budget): { state: State, note?: string } {
  try { return { state: sameSnapshot(input, sample(config, input.path, remaining)) ? 'match' : 'changed' } }
  catch (e) { return unknown(e) }
}

// A later observation must never upgrade a mismatch or a missing end sample.
// Errors after launch must not discard the command's exit status.
export function compareInputs(config: Config, inputs: (Sample | Tracked)[], remaining = sampleBudget()): Tracked[] {
  return inputs.map(input => {
    if ('state' in input && input.state !== 'match') return input
    return { ...input, ...current(config, input, remaining) }
  })
}

export function inputReceipt(config: Config, tracked: Tracked[], remaining = sampleBudget(), journal?: Journal) {
  const files = compareInputs(config, tracked, remaining).map(({ path, version, state, note }) => ({ path, version, state, ...(note && { note }) }))
  const state: State = files.some(f => f.state === 'changed') ? 'changed'
    : files.some(f => f.state === 'unknown') ? 'unknown' : 'match'
  const warning = journal && buildWarning(config, tracked, journal, remaining)
  return { state, files, ...(warning && { buildWarning: warning }) }
}

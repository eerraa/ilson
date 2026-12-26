import { load } from './files.ts'
import { absoluteName, locate, walk } from './paths.ts'
import { fail, failure } from './protocol.ts'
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
type Sample = { path: string, version: string, stamp: string, producer?: string, warning?: Warning }
export type Tracked = (Sample & { state: State }) | { path: string, state: 'unknown', version?: never, stamp?: never }

function stamp({ stat }: ReturnType<typeof walk>) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function charge(config: Config, path: string, remaining: Budget) {
  const file = walk(config, path)
  // Charge reads even when decoding fails, e.g. a binary build artifact.
  if (file.stat.isFile() && file.stat.size <= remaining.bytes) remaining.bytes -= Number(file.stat.size)
  return file
}

function sample(config: Config, path: string, remaining: Budget): Sample {
  const limit = remaining.bytes
  const file = charge(config, path, remaining)
  const { version } = load(file, limit)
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
  for (const row of journal.recentPassingTracked()) {
    const files = JSON.parse(row.tracked) as Tracked[]
    const hit = files.find(f => pathKey(config, f.path) === target)
    if (!hit) continue
    const sig = (row.produced ? 'build:' : 'check:') + files.map(f => pathKey(config, f.path)).sort().join('\0')
    if (seen.has(sig)) continue
    seen.add(sig)
    if (hit.state === 'match' && hit.version === version) continue
    stale.push(row.op)
    if (stale.length === 4) break
  }
  return stale.length ? stale : undefined
}

export function trackInputs(config: Config, paths: string[], call: Call, journal: Journal) {
  const remaining = sampleBudget()
  const inputs = paths.map(path => {
    call.check()
    return sample(config, path, remaining)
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
      const state = needsSample ? currentState(config, source, budget) : source.state
      if (state === 'changed') changed = true
      else if (state !== 'match') warning = 'unknown'
    }
    if (changed) return 'changed'
  }
  return warning
}

// A build may create a missing file. Unchanged old output is not evidence
// of a fresh build, even if the process exits successfully.
export function beforeBuild(config: Config, paths: string[], call: Call) {
  return paths.map(path => {
    call.check()
    try {
      const file = walk(config, path)
      if (!file.stat.isFile()) fail('invalid', 'Expected a build output file')
      return { path, before: stamp(file) }
    } catch (error) {
      if (failure(error).code !== 'not_found') throw error
      return { path, before: null }
    }
  })
}

export function afterBuild(config: Config, outputs: ReturnType<typeof beforeBuild>): Tracked[] {
  const remaining = sampleBudget()
  return outputs.map(({ path, before }) => {
    try {
      const now = sample(config, path, remaining)
      return { ...now, state: now.stamp === before ? 'unknown' : 'match' }
    } catch { return { path, state: 'unknown' } }
  })
}

export function savedState(config: Config, path: string, version: unknown, remaining: { bytes: number }): State {
  if (!version) return 'unknown'
  try { return sample(config, path, remaining).version === version ? 'match' : 'changed' }
  catch { return 'unknown' }
}

function currentState(config: Config, input: Sample | Tracked, remaining: Budget): State {
  try { return sameSnapshot(input, sample(config, input.path, remaining)) ? 'match' : 'changed' }
  catch { return 'unknown' }
}

// A later observation must never upgrade a mismatch or a missing end sample.
// Errors after launch must not discard the command's exit status.
export function compareInputs(config: Config, inputs: (Sample | Tracked)[], remaining = sampleBudget()): Tracked[] {
  return inputs.map(input => {
    if ('state' in input && input.state !== 'match') return input
    return { ...input, state: currentState(config, input, remaining) }
  })
}

export function inputReceipt(config: Config, tracked: Tracked[], remaining = sampleBudget(), journal?: Journal) {
  const files = compareInputs(config, tracked, remaining).map(({ path, version, state }) => ({ path, version, state }))
  const state: State = files.some(f => f.state === 'changed') ? 'changed'
    : files.some(f => f.state === 'unknown') ? 'unknown' : 'match'
  const warning = journal && buildWarning(config, tracked, journal, remaining)
  return { state, files, ...(warning && { buildWarning: warning }) }
}

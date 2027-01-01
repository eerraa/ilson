import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CodemodeOutputItem } from '@earendil-works/pi-codemode'
import { hash, size } from './protocol.ts'
import type { Config, Result } from './protocol.ts'

// Cache the payload digest in this worker. Always require the saved record,
// including on later pages of a file already checked.
const digests = new Map<string, { length: number, mtimeMs: number, digest: string }>()

export function verifyScript(fd: number, path: string, length: number, mtimeMs: number) {
  const record = readFileSync(path + '.bytes', 'utf8')
  if (!record.startsWith(length + ' ')) throw new Error('Unverified script length')
  let state = digests.get(path)
  if (!state || state.length !== length || state.mtimeMs !== mtimeMs) {
    state = { length, mtimeMs, digest: hash(readFileSync(fd)) }
    digests.set(path, state)
  }
  if (record !== length + ' ' + state.digest) throw new Error('Unverified script digest')
}

function discard(path: string) {
  for (const file of [path + '.bytes', path]) try { unlinkSync(file) } catch { /* A later sweep counts any partial file. */ }
}

// Kept separately from job output so scripts cannot evict a command's log.
// At most one script per worker. Recount on save, including after a restart.
function retain({ limits, stateDir }: Config, json: string) {
  const length = Buffer.byteLength(json)
  let bytes = length
  if (bytes > limits.scriptOutputBytes) return
  const id = randomUUID()
  const saved = join(stateDir, id + '.script')
  // First of all, so that an output that cannot be saved costs no older one.
  try {
    writeFileSync(saved, json, { flag: 'wx' })
    writeFileSync(saved + '.bytes', length + ' ' + hash(json), { flag: 'wx' })
  } catch { discard(saved); return }
  const names = readdirSync(stateDir)
  // Another program may have held the record of a file when that one went.
  for (const name of names) if (/^[a-f0-9-]{36}\.script\.bytes$/.test(name) && !names.includes(name.slice(0, -6))) {
    try { unlinkSync(join(stateDir, name)) } catch { /* Retry on a later sweep. */ }
  }
  const files = names.filter(name => /^[a-f0-9-]{36}\.script$/.test(name) && !name.startsWith(id)).map(name => {
    const path = join(stateDir, name)
    const stat = statSync(path)
    bytes += stat.size
    return { path, stat }
  }).sort((a, b) => a.stat.birthtimeMs - b.stat.birthtimeMs)
  let count = files.length + 1
  for (const { path, stat } of files) {
    if (count <= limits.scriptOutputs && bytes <= limits.scriptOutputBytes) break
    try {
      unlinkSync(path)
      digests.delete(path)
      bytes -= stat.size
      count--
      const metadata = path + '.bytes'
      if (statSync(metadata, { throwIfNoEntry: false })) unlinkSync(metadata)
    } catch { /* Retry on a later sweep. */ }
  }
  // Another program holds the older ones.
  if (count > limits.scriptOutputs || bytes > limits.scriptOutputBytes) { discard(saved); return }
  return id
}

export function scriptOutput(config: Config, items: CodemodeOutputItem[], value: unknown,
                             tokens: number, space: number): Result {
  let index = 0
  const output = items.map(item => item.type === 'text' ? item.text : '[image ' + (++index) + ']').join('\n')
  const full = { ...(items.length && { output }), value: value ?? null }
  const json = JSON.stringify(full)
  const chars = Math.min(tokens, config.limits.scriptOutputTokens) * 4
  if (json.length <= chars && Buffer.byteLength(json) <= space) return full

  let scriptOutput
  try { scriptOutput = retain(config, json) } catch { /* Return the preview even when storage fails. */ }
  const info = scriptOutput ? { scriptOutput } : { outputRemoved: true }
  const preview = (length: number) => {
    const half = Math.floor(length / 2)
    const head = json.slice(0, length - half).replace(/[\uD800-\uDBFF]$/, '')
    const tail = json.slice(json.length - half).replace(/^[\uDC00-\uDFFF]/, '')
    return { ...info, truncated: true, output: head + '…[truncated]…' + tail }
  }
  // JSON encoding the preview escapes quotes and backslashes a second time.
  let low = 0, high = Math.min(json.length, space, chars)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (size(preview(mid)) <= space) low = mid
    else high = mid - 1
  }
  return preview(low)
}

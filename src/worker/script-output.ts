import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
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

// Kept separately from job output so scripts cannot evict a command's log.
// At most one script per worker. Recount on save, including after a restart.
function retain({ limits, stateDir }: Config, json: string) {
  const length = Buffer.byteLength(json)
  let bytes = length
  if (bytes > limits.scriptOutputBytes) return
  const files = readdirSync(stateDir).filter(name => /^[a-f0-9-]{36}\.script$/.test(name)).map(name => {
    const path = join(stateDir, name)
    const stat = statSync(path)
    bytes += stat.size
    return { path, stat }
  }).sort((a, b) => a.stat.birthtimeMs - b.stat.birthtimeMs)
  let count = files.length + 1
  for (const { path, stat } of files) {
    if (count <= limits.scriptOutputs && bytes <= limits.scriptOutputBytes) break
    unlinkSync(path)
    digests.delete(path)
    const metadata = path + '.bytes'
    if (statSync(metadata, { throwIfNoEntry: false })) unlinkSync(metadata)
    bytes -= stat.size
    count--
  }
  const id = randomUUID()
  const path = join(stateDir, id + '.script')
  const fd = openSync(path, 'wx')
  try {
    try { writeFileSync(fd, json) } finally { closeSync(fd) }
    writeFileSync(path + '.bytes', length + ' ' + hash(json), { flag: 'wx' })
    return id
  } catch {
    try { unlinkSync(path + '.bytes') } catch { /* No complete metadata. */ }
    try { unlinkSync(path) } catch { /* A later sweep counts any partial file. */ }
  }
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

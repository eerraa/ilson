import { CODEMODE_OPTIONS_PREFIX as prefix, parseCodemodeSource } from '@earendil-works/pi-codemode/source'
import type { Receipt } from './protocol.ts'

// compact_reads controls only the router's reply. Forward a normal Pi script
// with the original body and line numbers. Pi validates all other options.
export function scriptOptions(script: string) {
  let compactReads = false
  const newline = script.indexOf('\n')
  const first = newline < 0 ? '' : script.slice(0, newline).trimStart()
  if (first.startsWith(prefix)) {
    let fields
    try { fields = JSON.parse(first.slice(prefix.length)) } catch { /* Use Pi's diagnostic below. */ }
    if (fields && Object.hasOwn(fields, 'compact_reads')) {
      if (typeof fields.compact_reads !== 'boolean') throw new Error('compact_reads must be a boolean')
      compactReads = fields.compact_reads
      delete fields.compact_reads
      script = prefix + ' ' + JSON.stringify(fields) + script.slice(newline)
    }
  }
  return { script, compactReads, options: parseCodemodeSource(script).options }
}

// Only coalesce adjacent runs of the same tool in the released snapshot.
// durationMs sums the individual durations and can exceed wall time.
export type PublicReceipt = Receipt & { count?: number }
export function compactReadReceipts(calls: readonly Receipt[]) {
  const result: PublicReceipt[] = []
  for (const call of calls) {
    const last = result.at(-1)
    if (last && last.tool === call.tool && last.code === 'ok' && call.code === 'ok' &&
        last.op === undefined && call.op === undefined &&
        (call.tool === 'pc_read' || call.tool === 'pc_glob' || call.tool === 'pc_grep')) {
      last.count = (last.count ?? 1) + 1
      last.durationMs += call.durationMs
    } else result.push({ ...call })
  }
  return result
}

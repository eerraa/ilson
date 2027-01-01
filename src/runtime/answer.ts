import { z } from 'zod'
import type { Tool } from '../core/agents.ts'
import { fileOutputs } from '../worker/file-outputs.ts'
import { jobOutputs } from '../worker/job-outputs.ts'

type Fields = Record<string, unknown>
type Hit = z.infer<typeof fileOutputs.pc_grep>['matches'][number]
// Use the worker's field types before moving or omitting data. Top-level
// extensions (e.g. projectGuidance) stay on the original object; never emit
// the validator's parsed copy. A zero count is redundant only beside [].
const grepPage = fileOutputs.pc_grep.extend({ linesCut: z.int().nonnegative().optional() })
  .partial({ nextCursor: true, stopReason: true }).loose()
const isGrep = (r: Fields): r is Fields & { matches: Hit[] } => grepPage.safeParse(r).success
const filePage = fileOutputs.pc_read.options[0].loose()
const editDetail = fileOutputs.pc_edit.options[1].loose()
const jobReceipt = jobOutputs.pc_exec.loose()
const listCursor = jobOutputs.pc_job.options[1].shape.nextCursor.optional()
const isJob = (r: unknown): r is Fields => jobReceipt.safeParse(r).success

function groupHits(matches: Hit[]) {
  const grouped: Fields[] = []
  for (let i = 0; i < matches.length;) {
    const first = matches[i]!
    let end = i + 1
    while (end < matches.length && matches[end]!.path === first.path) end++
    // Compared with flat hits, a group adds {"hits":[]} and saves one
    // "path":value, per extra hit. The actual hit text never needs re-encoding.
    const repeats = end - i - 1
    if (repeats && repeats * Buffer.byteLength('"path":' + JSON.stringify(first.path) + ',') >= '{"hits":[]}'.length) {
      const hits = matches.slice(i, end).map(({ path, ...hit }) => hit)
      grouped.push({ path: first.path, hits })
    } else {
      for (let j = i; j < end; j++) grouped.push(matches[j]!)
    }
    i = end
  }
  return grouped.length === matches.length ? matches : grouped
}

function command(row: Fields, list: boolean) {
  const exited = row.status === 'exited' && Number.isSafeInteger(row.code)
  if (list && !exited) return row
  const lossless = row.droppedBytes === 0 && typeof row.totalBytes === 'number' &&
    row.totalBytes >= 0 && Number.isSafeInteger(row.totalBytes) && row.keptBytes === row.totalBytes
  if (!exited && !lossless) return row
  const shown = { ...row }
  if (lossless) delete shown.keptBytes
  if (exited) delete shown.timeoutSeconds
  if (list) {
    delete shown.elapsedSeconds
    delete shown.shell
    delete shown.shellVersion
  }
  return shown
}

// Only the direct MCP success body passes here. Nested script values, the
// journal, managed reads, errors and unrecognized result shapes stay intact.
export function projectAnswer(tool: Tool, result: Fields): Fields {
  switch (tool) {
    case 'pc_grep': {
      if (!isGrep(result)) break
      const shown: Fields = { ...result, matches: groupHits(result.matches) }
      if (Array.isArray(result.skippedLines) && result.linesCut === result.skippedLines.length) delete shown.linesCut
      return shown
    }
    case 'pc_read': {
      if (result.partialLine !== false || !filePage.safeParse(result).success) break
      const { partialLine, ...page } = result
      return page
    }
    case 'pc_edit': {
      if (!editDetail.safeParse(result).success) break
      const { normalized, ...detail } = result
      if (detail.truncated === false) delete detail.truncated
      if (detail.bomPreserved === false) delete detail.bomPreserved
      return detail
    }
    case 'pc_job': {
      if (Array.isArray(result.jobs)) {
        if (!listCursor.safeParse(result.nextCursor).success || !result.jobs.every(row => isJob(row) && typeof row.op === 'string')) break
        return { ...result, jobs: result.jobs.map(row => command(row, true)) }
      }
      // Fall through for a single command, but not review, edits or scriptOutput.
    }
    case 'pc_exec':
      if (isJob(result)) return command(result, false)
  }
  return result
}

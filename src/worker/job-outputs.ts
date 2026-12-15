import { z } from 'zod'

// The journal retains status even when a page is unavailable or the answer
// budget only fits a receipt. List entries carry op and never include pages.
const flag = z.literal(true).optional()
const count = z.int().nonnegative()
const status = {
  job: z.string(),
  status: z.enum(['running', 'exited', 'timed_out', 'cancelled', 'failed_to_start', 'unknown']),
  code: z.int().optional(),
  shell: z.enum(['powershell', 'bash']).optional(), shellVersion: z.string().nullable().optional(),
  elapsedSeconds: z.number().optional(), timeoutSeconds: z.number().optional(),
  totalBytes: count.optional(), keptBytes: count.optional(), droppedBytes: count.optional(),
  droppedRange: z.strictObject({ start: count, end: count }).optional(),
  outputTruncated: flag, outputError: z.string().optional(),
}
const page = { output: z.string(), more: z.boolean(), nextCursor: count }
const command = z.strictObject({
  ...status, truncated: flag, outputRemoved: flag,
  ...z.object(page).partial().shape,
  tail: z.string().optional(), tailStart: count.optional(), tailEnd: count.optional(),
})
const list = z.strictObject({
  jobs: z.array(z.strictObject({ ...status, op: z.string() })), nextCursor: count.nullable(),
})
const scriptOutput = z.string()

export const jobOutputs = {
  pc_exec: command,
  pc_job: z.union([
    command.extend({ cancellation: z.enum(['requested', 'ended']).optional() }),
    list,
    z.strictObject({ scriptOutput, ...page }),
    z.strictObject({ scriptOutput, outputRemoved: z.literal(true) }),
    z.strictObject({ scriptOutput, outputError: z.string(), outputTruncated: z.literal(true) }),
  ]),
}

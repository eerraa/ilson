import { z } from 'zod'

// The journal retains status even when a page is unavailable or the answer
// budget only fits a receipt. List entries carry op and never include pages.
const flag = z.literal(true).optional()
// What Ilson itself has to say. The output is the program's alone.
const note = z.string().optional()
const count = z.int().nonnegative()
const status = {
  job: z.string(),
  status: z.enum(['running', 'exited', 'timed_out', 'cancelled', 'failed_to_start', 'unknown']),
  code: z.int().optional(),
  interrupted: flag,
  shell: z.enum(['powershell', 'bash']).optional(), shellVersion: z.string().nullable().optional(),
  elapsedSeconds: z.number().optional(), timeoutSeconds: z.number().optional(),
  totalBytes: count.optional(), keptBytes: count.optional(), droppedBytes: count.optional(),
  droppedRange: z.strictObject({ start: count, end: count }).optional(),
  outputTruncated: flag, outputError: z.string().optional(),
}
const page = { output: z.string(), more: z.boolean(), nextCursor: count }
const state = z.enum(['match', 'changed', 'unknown'])
const inputs = z.strictObject({
  buildWarning: z.enum(['changed', 'unknown']).optional(),
  state, files: z.array(z.strictObject({ path: z.string(), version: z.string(), state, note })).optional(),
}).meta({ title: 'JobInputs' })
const outputs = z.strictObject({
  state, files: z.array(z.strictObject({ path: z.string(), version: z.string().optional(), state, note })).optional(),
}).meta({ title: 'JobOutputs' })
const command = z.strictObject({
  inputs: inputs.optional(), outputs: outputs.optional(),
  ...status, note, truncated: flag, outputRemoved: flag,
  ...z.object(page).partial().shape,
  tail: z.string().optional(), tailStart: count.optional(), tailEnd: count.optional(),
})
const list = z.strictObject({
  jobs: z.array(z.strictObject({ ...status, op: z.string() })), nextCursor: count.nullable(),
})
// Edit history and review report an edit's status the same way.
const edit = { status: z.enum(['saved', 'pending', 'unknown']), version: z.string().optional() }
const scriptOutput = z.string()

export const jobOutputs = {
  pc_exec: command.extend({ earlierRun: flag }),
  pc_job: z.union([
    command.extend({ cancellation: z.enum(['requested', 'ended']).optional() }),
    list,
    z.strictObject({ review: z.array(z.union([
      z.strictObject({ op: z.string(), path: z.string(), current: state, ...edit }),
      z.strictObject({ op: z.string(), job: z.string(), status: status.status, code: status.code,
        interrupted: flag, inputs: inputs.optional(), outputs: outputs.optional() }),
    ])), nextCursor: count.nullable() }),
    z.strictObject({ edits: z.array(z.strictObject({ op: z.string(), path: z.string(), ...edit })), nextCursor: count.nullable() }),
    z.strictObject({ scriptOutput, ...page }),
    z.strictObject({ scriptOutput, outputRemoved: z.literal(true) }),
    z.strictObject({ scriptOutput, outputError: z.string(), outputTruncated: z.literal(true) }),
  ]),
}

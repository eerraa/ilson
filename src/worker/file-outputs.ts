import { z } from 'zod'

// The worker returns a page even when there are no hits before a scan limit.
const nextCursor = z.string().nullable()
const searchPage = { nextCursor, stopReason: z.enum(['end', 'limit', 'scanBudget', 'time', 'bytes']) }
const position = { path: z.string(), line: z.int().positive() }
const flag = z.literal(true).optional()
const hit = z.strictObject({
  ...position, text: z.string(), before: z.array(z.string()).optional(), after: z.array(z.string()).optional(),
  truncated: flag, contextTruncated: flag,
})
const entry = z.strictObject({ name: z.string(), kind: z.enum(['directory', 'file']), size: z.int().nonnegative() })
const version = z.string(), pixels = z.int().positive()
const edited = { replacements: z.int().positive(), firstChangedLine: z.int().positive() }
const staleJobs = z.array(z.string()).optional()
// The byte cap may leave only a compact receipt after a successful publication.
const compact = z.strictObject({ version, truncated: z.literal(true), earlierRun: flag })

export const fileOutputs = {
  pc_read: z.union([
    z.strictObject({ version, line: z.int().positive(), totalLines: z.int().positive(), endLine: z.int().positive(),
      partialLine: z.boolean(), nextCursor, text: z.string() }),
    z.strictObject({ folder: z.string(), entries: z.array(entry), nextCursor,
      access: z.strictObject({ write: z.boolean(), commands: z.enum(['none', 'named', 'all']) }).optional() }),
  ]),
  // Inside a script. A direct call gets the picture as its own block instead of the images field.
  pc_view: z.strictObject({ version, width: pixels, height: pixels,
    region: z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), width: pixels, height: pixels }).optional(),
    shown: z.strictObject({ width: pixels, height: pixels }), transparent: flag,
    images: z.array(z.strictObject({ type: z.literal('image'), mimeType: z.enum(['image/png', 'image/jpeg']), data: z.string() })) }),
  pc_glob: z.strictObject({ files: z.array(z.string()), ...searchPage }),
  pc_grep: z.strictObject({ matches: z.array(hit), ...searchPage, note: z.string().optional(), incomplete: flag, nonText: z.array(z.string()).optional(),
    linesCut: z.int().positive().optional(), skippedLines: z.array(z.strictObject(position)).optional() }),
  pc_write: z.union([z.strictObject({ version, createdFolders: z.array(z.string()).optional(), staleJobs, earlierRun: flag }), compact]),
  pc_edit: z.union([
    z.strictObject({ checked: z.literal(true), ...edited }),
    z.strictObject({ version, ...edited, normalized: z.boolean(), bomPreserved: z.boolean(), diff: z.string(), truncated: z.boolean(), staleJobs, earlierRun: flag }),
    z.strictObject({ version, ...edited, truncated: z.literal(true), earlierRun: flag }),
    compact,
  ]),
}

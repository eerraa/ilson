import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Picture } from './images.ts'

const text = z.string().refine(s => s.isWellFormed() && !s.includes('\0'), 'Use well-formed Unicode without NUL')
const name = text.refine(s => s.length > 0, 'Use a nonempty string')
const env = z.record(name.refine(s => !s.includes('=')), text)
const op = name.refine(s => s.length <= 256, 'Use at most 256 UTF-16 units')
const id = z.union([name, z.int().nonnegative()]).transform(String)
const positive = z.int().positive()
export const requestBytes = 1024 * 1024
export const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
// A stale base must carry the current version. Compact job replies also
// preserve the cancellation decision, even when no output page fits.
export const answerBytes = positive.min(Math.max(
  size({ error: { code: 'changed', message: 'Read again', version: '0'.repeat(64) } }),
  size({ job: '0'.repeat(36), status: 'failed_to_start', cancellation: 'ended', truncated: true }),
  size({ calls: [], error: { code: 'script_error', message: 'Failed', line: null } }),
))
export const jobOutputs = positive.default(256)
export const callCeilingSeconds = 115
export const waitMarginSeconds = 5
export const maxWaitSeconds = positive.max(callCeilingSeconds - waitMarginSeconds).default(100)
// The longest a command may ask to run. Without asking it gets ten minutes, so that a forgotten one ends.
export const maxRunSeconds = 4 * 3600
export const scriptLimits = {
  scriptReads: positive.max(64).default(8),
  scriptOutputTokens: positive.default(24576),
  scriptOutputBytes: positive.default(256 * 1024 * 1024),
  scriptOutputs: positive.default(64),
}

export const hello = z.object({
  jobEvents: z.boolean().optional(),
  t: z.literal('hello'), mark: name, incarnation: name, connection: name, agent: name,
  journalExpected: z.boolean(), root: name, rootId: z.object({ dev: id, ino: id }), write: z.boolean(),
  commands: z.enum(['none', 'named', 'all']),
  programs: z.array(z.object({ name, path: name, args: z.array(text), env: env.optional() })),
  // Protected folders below a drive root. A drive root without this list is refused.
  exclusions: z.array(z.object({ path: name, dev: name.nullable(), ino: name.nullable() })).optional(),
  policyAutomatic: z.boolean().optional(),
  guidanceRoots: z.array(name).optional(),
  // Only an opt-in policy worker gets these. They add Windows absolute paths inside each root, pinned by
  // identity and with its protected folders. Without the list only root-relative paths exist.
  policyRoots: z.array(z.object({ root: name, rootId: z.object({ dev: name, ino: name }),
    exclusions: z.array(z.object({ path: name, dev: name.nullable(), ino: name.nullable() })) })).optional(),
  stateDir: name, launcher: name, shells: z.object({ powershell: name.nullable(), bash: name.nullable() }),
  identityEnv: env, stripEnv: z.array(name),
  limits: z.object({ ...scriptLimits, answerBytes, jobOutputs, maxWaitSeconds, commands: z.int().nonnegative(),
    outputBytes: z.int().nonnegative(), jobOutputBytes: z.int().nonnegative() }),
})
export type Config = z.infer<typeof hello>
const path = text.describe('Relative path. Use "." for root.')
const cursor = name.optional().describe('Previous nextCursor for this query.')
const search = { path: path.default('.').describe('File or folder to search. The default is the assigned folder.'), cursor }
export const literalGrepNote = 'pattern was searched as literal text. Set literal:false for a regex.'
const glob = 'Case-insensitive file glob relative to path. Use / or backslash.'
const change = op.describe('Unique ID (max 256). Retry unchanged. earlierRun: old result.')
const base = name.describe('File version returned by pc_read for the original bytes.')
const waitSeconds = z.number().nonnegative()
const edge = z.number().nonnegative().optional(), side = z.number().positive().optional()
const exec = { op: change,
  cwd: text.default('.').describe('Relative folder.'),
  timeoutSeconds: z.number().positive().optional().describe('Default 600, max ' + maxRunSeconds + ' s.'),
  waitSeconds: waitSeconds.default(30).describe('Wait seconds. Cap defaults to 100.'),
  track: z.array(name).max(16).optional().describe('Input files or folders, 16 MiB.'),
  produces: z.array(name).max(16).optional().describe('Build outputs with track.') }

export const schemas = {
  pc_code: z.strictObject({ script: name.describe('Body of an async JavaScript function. Use await for tools and return a JSON value.') }),
  pc_read: z.strictObject({ path, cursor,
    offset: positive.optional().describe('First line (1-based). Omit cursor.'),
    lineNumbers: z.boolean().optional().describe('Start file lines with "N: ", to cite them. Not for pc_edit.'),
    version: name.optional().describe('Require this file version.'),
    limit: positive.default(2000).describe('Up to 2,000 lines or entries.') }),
  pc_view: z.strictObject({ path,
    x: edge.describe('Left edge of a part, in pixels of the file.'), y: edge.describe('Its top edge.'),
    width: side.describe('Its width.'), height: side.describe('Its height.') }),
  pc_glob: z.strictObject({ ...search, pattern: name.describe(glob),
    limit: positive.max(1000).default(1000).describe('Maximum files per page, 1–1,000.') }),
  pc_grep: z.strictObject({ ...search, limit: positive.max(100).default(100).describe('Maximum hits per page, 1–100.'),
    pattern: text.describe('What to find on each line.'),
    glob: name.optional().describe(glob), literal: z.boolean().default(true).describe('Set false for a JavaScript regular expression.'),
    ignoreCase: z.boolean().default(false).describe('Ignore letter case.'),
    context: z.int().min(0).max(20).default(0).describe('Lines before and after each hit, 0 to 20.') }),
  pc_write: z.strictObject({ path, op: change,
    mode: z.enum(['create', 'replace', 'append']).describe('create is for a new file only.'),
    base: name.optional().describe('pc_read version, required for replace. append checks it if given.'),
    content: text.describe('UTF-8 text without NUL. The whole encoded request must fit in 1 MiB.') }),
  pc_edit: z.strictObject({ path, op: change, base,
    check: z.boolean().optional().describe('Validate only. No writes or op reservation.'),
    exact: z.boolean().default(false).describe('Match and insert verbatim, including BOM and line endings.'),
    all: z.boolean().default(false).describe('Replace every match of each target. Otherwise each must occur exactly once.'),
    edits: z.array(z.strictObject({ old: text.refine(s => s.length > 0, 'Empty target, 0 usable matches. Copy nonempty original text').describe('Nonempty original text.'),
      new: text.describe('Replacement text. Use an empty string to delete the match.') }))
      .min(1).max(1000).describe('One to 1,000 non-overlapping replacements against the original version.') }),
  pc_exec: z.union([
    z.strictObject({ ...exec, script: text.describe('Shell script.'),
      shell: z.enum(['powershell', 'bash']).describe('Script shell.') }),
    z.strictObject({ ...exec, program: name.describe('Approved name, program on PATH or a path such as .\\tool.exe.'),
      args: z.array(text).describe('Extra arguments or [].') }),
  ]),
  pc_job: z.strictObject({
    review: z.boolean().optional().describe('Recheck recent edits and tracked jobs.'),
    edits: z.boolean().optional().describe('Saved edits by cursor or op. Write access required.'),
    scriptOutput: z.uuid().optional().describe('Full pc_code output handle. Use only with cursor. Available even without commands.'),
    job: name.optional().describe('Job id from pc_exec. Omit both selectors to list jobs.'),
    op: op.optional().describe('Original pc_exec operation id to look up instead of job.'),
    cancel: z.boolean().default(false).describe('Stop one job and descendants. Recheck status.'),
    cursor: z.union([z.int().nonnegative('Use a nonnegative integer'), z.string().regex(/^\d+$/).transform(Number)]).optional()
      .describe('Pass nextCursor unchanged. Omit on first page.'),
    waitSeconds: waitSeconds.default(0).describe('Seconds to wait for a selected job. Default 0. Cap defaults to 100.') }),
}
export type Args<K extends keyof typeof schemas> = z.infer<typeof schemas[K]>
// They change nothing, so a script may run several at once and its receipts can be grouped.
export const fileReads: ReadonlySet<string> = new Set(['pc_read', 'pc_view', 'pc_glob', 'pc_grep'])
export const codes = ['withheld', 'denied', 'busy', 'changed', 'in_use', 'not_found', 'exists',
  'refused_path', 'too_large', 'not_text', 'invalid', 'unknown_outcome', 'deadline', 'unsupported',
  'script_error', 'memory_limit', 'call_limit', 'worker_lost'] as const
// Inner calls resolve with { error } on failure. Only the outer script can carry partial output.
export const toolFailure = z.strictObject({
  code: z.enum(codes), message: z.string(), version: z.string().optional(), totalLines: positive.optional(),
  nextCursor: positive.optional(), job: z.string().optional(), createdFolders: z.array(z.string()).optional(), omittedFolders: z.int().nonnegative().optional(),
}).meta({ title: 'ToolFailure' })
export type Failure = z.infer<typeof toolFailure> & { partial?: Result, line?: number | null }
export type Receipt = { tool: string, op?: string, code: string, durationMs: number,
  command?: { status: string, exitCode?: number, interrupted?: true } }
export type Result = Record<string, unknown>
export type Outcome = { ok: true, result: Result, images?: Picture[] } | { ok: false, error: Failure }

export function fail(code: typeof codes[number], message: string, details = {}): never {
  throw { code, message, ...details }
}
// Keep field names at the front even for a tiny configured answer or a long parser diagnostic.
export function fitFailure(error: Failure, max: number): Failure {
  if (size({ error }) <= max) return error
  if (error.code === 'changed' && error.version) return { code: 'changed', message: 'Read again', version: error.version }
  const fitted: Failure = { code: error.code, message: '', job: error.job, nextCursor: error.nextCursor, createdFolders: error.createdFolders }
  if (error.createdFolders && size({ error: fitted }) > max) {
    // Keep whole paths. A single long name can exceed even an empty envelope.
    fitted.createdFolders = []
    fitted.omittedFolders = error.createdFolders.length
    fitted.message = error.code === 'deadline' ? 'Retry same op' : 'Partial'
    let left = max - size({ error: fitted })
    for (const folder of error.createdFolders) {
      left -= size(folder) + Number(fitted.createdFolders.length > 0)
      if (left < 0) break
      fitted.createdFolders.push(folder)
      fitted.omittedFolders--
    }
    return fitted
  }
  if (size({ error: fitted }) > max) delete fitted.job
  let room = max - size({ error: fitted })
  for (const char of error.message) {
    room -= size(char) - 2
    if (room < 0) break
    fitted.message += char
  }
  return fitted
}

export function failure(e: unknown): Failure {
  if (e instanceof z.ZodError) {
    let issue = e.issues[0]!
    if (issue.code === 'invalid_union') {
      if (issue.path[0] === 'cursor') return { code: 'invalid', message: 'cursor must be a nonnegative integer or digit string' }
      // Prefer the closest pc_exec form so an argv error does not ask for a shell.
      issue = issue.errors.reduce((a, b) => a.length <= b.length ? a : b)[0]!
    }
    const field = issue.path.map(k => typeof k === 'number' ? '[' + k + ']' : '.' + String(k)).join('').slice(1)
    const unknown = e.issues.flatMap(i => i.code === 'unrecognized_keys' ? i.keys : [])
    const known = unknown.length && issue.code !== 'unrecognized_keys' ? '. Unknown field: ' + unknown.slice(0, 4).join(', ') : ''
    const message = field === 'edits' && issue.code === 'invalid_type'
      ? 'edits must be an array of {old, new} string pairs'
      : (field || 'arguments') + ' — ' + issue.message
    return { code: 'invalid', message: (message + known).slice(0, 256).toWellFormed() }
  }
  if (e && typeof e === 'object' && !(e instanceof Error) && 'code' in e) return e as Failure
  switch ((e as NodeJS.ErrnoException)?.code) {
    case 'ENOENT': return { code: 'not_found', message: 'Path does not exist' }
    case 'ENAMETOOLONG': return { code: 'invalid', message: 'The command is longer than Windows allows. Save the script to a file and run that' }
    case 'EEXIST': return { code: 'exists', message: 'Path already exists' }
    case 'EACCES': case 'EPERM': case 'EBUSY': return { code: 'in_use', message: 'Access refused' }
    case 'ENOSPC': return { code: 'too_large', message: 'The disk is full' }
    default: return { code: 'invalid', message: 'Operation failed' }
  }
}
export const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

// Omit credential-shaped strings even when pasted into a logged field. An approval code stands alone and is upper case,
// or was typed in lower case and has a digit. So names such as team-lead or install-agent.md stay readable.
export function redact(value: string) {
  return value.replace(/[\w-]{43,}|(?<![\w-])(?:[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}|(?=[A-Za-z-]*\d)[A-HJ-NP-Za-hj-np-z2-9]{4}-[A-HJ-NP-Za-hj-np-z2-9]{4})(?![\w-])/g, '[redacted]')
}

// A command can carry a secret of any shape, so its text also loses what follows a telling name or stands in an address.
// This catches the usual forms only.
function redactCommand(value: string) {
  const secret = String.raw`(?:"[^"]*"?|'[^']*'?|[^\s"';&|]+)`
  const name = String.raw`[\w.-]*(?:passw(?:or)?d|passphrase|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?)[\w-]*`
  return redact(value.replace(/(:\/\/[^\s/:@]*:)[^\s/@]+@/g, '$1[redacted]@')
    .replace(/\b(bearer|basic)\s+[^\s"']+/gi, '$1 [redacted]')
    .replace(new RegExp(String.raw`(^|[\s"'{,;:$])((?:-{1,2}|\/)${name}(?:["']?\s*[=:]\s*|["']?\s+)|${name}["']?\s*[=:]\s*)(?!\[redacted\])${secret}`, 'gi'), '$1$2[redacted]')
    .replace(/(\s(?:-u|--user)[\s=]+["']?[^\s:"']+:)[^\s"']+/g, '$1[redacted]'))
}
// What a command ran, for the owner's own screen. Output is never logged.
export const commandChars = 600
function commandText(args: Result) {
  const words = typeof args.shell === 'string' ? args.script
    : typeof args.program === 'string' && Array.isArray(args.args)
      ? [args.program, ...args.args].map(w => /^[^\s"']+$/.test(String(w)) ? w : '"' + String(w).replaceAll('"', '\\"') + '"').join(' ') : undefined
  if (typeof words !== 'string') return
  const text = redactCommand(words.slice(0, 8192)).trim()
  return (text.length > commandChars ? text.slice(0, commandChars - 1).toWellFormed() + '…' : text) || undefined
}

// A skill or MCP call runs a program named by a digest alone. The log says what was called, never with which input.
function catalogTool(args: Result) {
  if (typeof args.program !== 'string' || !args.program.startsWith('catalog-sync-') || !Array.isArray(args.args)) return
  try {
    const { namespace, name } = JSON.parse(args.args[0])
    if (typeof namespace === 'string' && typeof name === 'string') return namespace + '/' + name
  } catch { /* The bridge refuses it. */ }
}

// Why a call was refused, in Ilson's own words.
export const reasonText = (message: string) => redact(message).slice(0, 160).toWellFormed()

export function audit(args: Result, tool?: string) {
  const clean = (s: unknown, chars = 120) => typeof s === 'string' ? redact(s).slice(0, chars) : undefined
  const catalog = catalogTool(args)
  return { op: clean(args.op), path: clean(args.path, 400), ...(catalog ? { catalog: clean(catalog) } : { program: clean(args.program) }), command: catalog ? undefined : commandText(args), shell: clean(args.shell),
    ...(args.check === true && Array.isArray(args.edits) && { check: true }),
    ...(args.review === true && { review: true }),
    ...(args.edits === true && { edits: true }),
    // Tells reading on from reading again.
    ...(Number.isSafeInteger(args.offset) && { offset: args.offset }),
    ...(tool === 'pc_read' && Number.isSafeInteger(args.limit) && { limit: args.limit }),
    ...(args.cursor !== undefined && args.cursor !== null && args.cursor !== '' && { next: true }),
    ...(typeof args.script === 'string' && { scriptLength: args.script.length, scriptHash: hash(args.script).slice(0, 12) }) }
}

// The answer while the journal can be read at most, for example because another program has it open.
export const recordInUse = 'The operation record of this connection is in use by another program or cannot be written now. ' +
  'This call changed nothing. Try again shortly, and tell the requester if it stays so.'
export let stopping = false
export function send(message: object) {
  if (!stopping) process.stdout.write(JSON.stringify(message) + '\n')
}
export function shutdown(error: string, code?: 'journal' | 'in_use') {
  if (!stopping) {
    stopping = true
    process.stdin.pause()
    process.stdout.write(JSON.stringify({ t: 'fatal', error, code }) + '\n', () => process.exit(1))
  }
}
export function fatal(error: string): never {
  shutdown(error)
  throw new Error(error)
}

// How long a writer waits for its turn in a folder before it is refused.
export const lockWaitMs = 10_000
// Private worker-to-router metadata. Never attach it to a tool result or script receipt.
export type FileAudit = { kind: 'folder' } | ({ key: string, revision: string } & (
  { kind: 'write' } | { kind: 'page', bytes: number, startByte: number, endByte: number,
    line: number, lines: number, totalLines: number, stop: 'end' | 'lines' | 'bytes',
    answerBytes: number, partialLine?: true, numbered?: true }
))
let sequence = 0
export class Call {
  fileAudit?: FileAudit
  guidanceFiles?: Set<string>
  scope = ''
  sync?: ReturnType<typeof import('../core/sync-store.ts').getSync>
  programs?: Config['programs']
  commitStore?: () => void
  images?: Picture[]
  id: string | number
  started = Date.now()
  effect = false
  inner = new Map<number, Call>()
  index?: number
  waitClipped = false
  createdFolders: string[] = []
  end: number
  cancelled = false
  controller = new AbortController()
  pending?: { type: string, seq: number, answer: (ok: boolean) => void }

  constructor(id: string | number, deadline: number) {
    this.id = id
    this.end = deadline
  }

  left() { return Math.max(0, this.end - Date.now()) }

  waitMs(seconds: number) {
    const requested = this.started + seconds * 1000 - Date.now()
    const available = this.left() - 150
    this.waitClipped = available < requested
    return Math.max(0, Math.min(available, requested))
  }

  check() {
    if (this.cancelled || !this.left()) fail('deadline', 'Call ended')
  }

  cancel() {
    this.cancelled = true
    for (const leaf of this.inner.values()) leaf.cancel()
    this.pending?.answer(false)
    this.controller.abort()
  }

  approvalPending = false
  async ask(type: 'permit' | 'lock' | 'inner' | 'policy', message: object) {
    this.check()
    const ok = await new Promise<boolean | undefined>(resolve => {
      // The router answers at once, only a lock may wait there for the writer that holds the folder.
      const timer = setTimeout(() => answer(undefined), Math.min(2000 + (type === 'lock' ? lockWaitMs : 0), this.left()))
      const answer = (value: boolean | undefined) => {
        clearTimeout(timer)
        this.pending = undefined
        resolve(value)
      }
      const seq = ++sequence
      this.pending = { type, seq, answer }
      send({ t: type, id: this.id, seq, index: this.index, ...message })
    })
    this.check()
    if (ok === undefined) fail('deadline', 'No acknowledgement. Retry with the same op and arguments.')
    if (!ok && type==='policy') fail('denied', this.approvalPending
      ? 'Owner approval pending. Ask the owner to check Connections and access, then retry this exact request within 5 minutes.'
      : 'Refused by the connection policy or owner. No change.')
    if (!ok && type !== 'lock') fail('denied', 'Permission refused or expired')
    if (!ok) fail('busy', 'Folder lock unavailable')
  }

  async permit(action: 'publish' | 'start' | 'cancel') {
    await this.ask('permit', { for: action })
    this.check()
  }
}

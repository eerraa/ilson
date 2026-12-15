import { z } from 'zod'
import type { Agents, Tool } from './agents.ts'
import { agentPattern } from './grants.ts'
import type { ToolProvider } from './router.ts'
import { failure, hash, schemas, toolFailure } from './worker/protocol.ts'
import { fileOutputs } from './worker/file-outputs.ts'
import { jobOutputs } from './worker/job-outputs.ts'
import type { Png } from './worker/images.ts'

const general = '\nUse your agent, relative paths, one call per 1 MiB request. Check platform errors for JSON error.code. Back off on busy. '
const access = 'Only owners can undo time expiry, preserving agent id and op history. Other ends are permanent. ' +
  'denied means this call changed nothing. If blocked, report to whoever launched you and stop.'
const lost = 'Lost reply, deadline or worker_lost'
const repeat = lost + ' or withheld may hide effects. On retry, keep the same op and arguments even after access returns. ' +
  'If you joined a running op, denied says nothing about its outcome. '
const jobAdvice = 'Check any returned job id with pc_job before choosing a new op. A start uses the op even on a nonzero exit. ' +
  'A refusal before launch leaves the op free. failed_to_start records a job without running the program. Correct with a new op. Inspect unknown first.'
const search = ' Globs ignore case. Use *, ?, ** across folders, {ts,tsx}, [a-z] or leading ! to exclude. ' +
  'Skips links, .git and inaccessible entries. .gitignore supports *, ?, **, # comments, ! negation, / anchors and trailing / for folders. No escapes or classes. ' +
  'Check stopReason. Follow nextCursor with the same query until null, even on empty pages. Single use. Restart if expired.'
const file = ' UTF-8 without NUL, 4 MiB before and after. On changed reread and recompute. On in_use check open handles.'
const job = ' Check status. Missing code is inconclusive. Exits including 126 are results. ' + jobAdvice
const output = ' Page combined output via nextCursor. tail previews [tailStart,tailEnd) of totalBytes. Cursors skip droppedRange [start,end). Caps may hide fields.'
function recovery(name: Tool) {
  switch (name) {
    case 'pc_code': return general + repeat + 'On unknown_outcome inspect the file or query pc_job by op. Retry reads and queries. ' + jobAdvice + ' ' + access
    case 'pc_read': return general + 'Check UTF-8 and NUL on not_text, path on refused_path. Retry reads after a lost reply, deadline or worker_lost. ' + access
    case 'pc_glob': case 'pc_grep': return general + 'Restart after a lost reply, deadline or worker_lost. ' + access
    case 'pc_write': case 'pc_edit': return general + repeat + 'Check paths on refused_path. Inspect files on unknown_outcome before retrying. ' + access
    case 'pc_exec': return general + repeat + 'Check shell on unsupported. On unknown_outcome query pc_job by op. Command capacity can stay zero. ' + access
    case 'pc_job': return general + 'Repeat queries after a lost reply, deadline or worker_lost. ' + access
  }
}
const descriptions: Record<Tool, string> = {
  pc_code: 'Run a raw async JavaScript body on the PC: chain several steps in one request and return one filtered summary. ' +
    'Know the exact name and arguments? Call it without a lookup. Pass agent only outside. ' +
    'Inside: await tools.pc_read({path:"notes.txt"}); granted MCP tools and skills: await tools.mcp__group__name({op,input}). ' +
    'Check each result.error?.code before using it. Keep job for pc_job. Use Promise.all for independent reads. Changes serialize but may overlap reads. Await dependencies. ' +
    'Unsure? await findTools("what",{namespace,limit}) for names and hints or await listGroups() for granted groups. ' +
    'Hints use a? for optional fields, a:enum or a:const for restricted values, (a | b) for alternatives. ' +
    'For details or "check api(name)", await api(name) before calling. For core tools await api(). ' +
    'For granted screenshots show PNGs with image(r.images[0]), never return base64. For desktop snapshots use await uiDiff(current.value,previous?.value). Use fresh refs. ' +
    'The script has no op. Failure does not undo inner changes. For long commands use pc_exec directly, then pc_job.\n' +
    'No Node, imports or network. For MCP status polls await sleep(1000), backing off to 5 s; one wait at a time, 1–10000 integer ms, inside the deadline. ' +
    'Use console.log(), text(), return JSON or exit(). store(key,value) and load(key) persist small nonsecret JSON per agent session on success. ' +
    'After a restart check recovery or await recovery() inside JS. Restart searches and refresh refs. For stateful MCP steps pass expectedSession from result.session. On session_lost recheck live state with a fresh op. ' +
    'Optional first line // @options: {"timeout_ms":100000,"max_output_tokens":12288,"compact_reads":true}\n' +
    'Default 100 s including waits, at most 115 s and 30 s computing. One script per agent, even identical overlapping scripts get busy. 256 MiB heap, up to 512 calls subject to receipt space. ' +
    'If truncated, use await readResult(scriptOutput) in a new script and filter {output?,value} locally. Check error. Above 16 pages or 512 KiB use pc_job pages. ' +
    'calls lists admitted calls in order with tool, durationMs, code and op if supplied within 256 UTF-16 units. ' +
    'compact_reads groups adjacent successful reads of the same file/search tool with count and summed durationMs. ' +
    'An ok means the tool answered. For pc_exec check status and code. If the value is lost, query pc_job by op.',
  pc_read: 'Read UTF-8 text or list folders including dotfiles.\nUse . for root. Join text verbatim. Pass nextCursor as cursor until null. ' +
    'A final LF can leave endLine < totalLines at EOF. When partialLine is false, offset endLine + 1 with version also works for more. On changed reread. ' +
    'Over 64 MiB or 20,000 entries gives too_large. Directory cursors index fresh listings. folder is absolute.',
  pc_glob: 'Find files by name.\n*.ts matches at any depth. src\\**\\*.ts starts under the search folder. Pass paths directly to pc_read.' + search,
  pc_grep: 'Search lines by literal text or JS regex (literal:false).\nHits give path and 1-based pc_read line. Missing before/after mean []. ' +
    'truncated marks clipped hits, contextTruncated clipped context. Check skippedLines (>1 MiB) and nonText paths per page. Keep hits before the first non-text line (NUL or bad UTF-8).' + search,
  pc_write: 'Create, replace or append verbatim text.\nCreate makes missing parents. Supply pc_read version as base except on create. ' +
    'Returns next version. Check createdFolders and omittedFolders on failure. Use pc_edit for targeted changes.' + file,
  pc_edit: 'Batch disjoint edits against one original file.\nCopy whitespace, merge overlaps, keep targets unique. ' +
    'Preserves BOM and local line endings by default. Use exact:true for verbatim edits. Returns version plus optional replacements, ' +
    'firstChangedLine (pc_read offset) and diff at original UTF-16 offsets. Reread if truncated.' + file,
  pc_exec: 'Use op with either program + args or shell + script.\nNamed programs require root cwd. Git Bash allows 32,000 UTF-16 units. ' +
    'Wait 30 s by default, cap 100 s. Use waitSeconds:0 to submit and pc_job by job or op to collect.' + output + job,
  pc_job: 'List jobs, collect or cancel one by job or op, or page a saved script result.\nSet waitSeconds to wait (default 0, cap 100 s). ' +
    'Poll while running even if more is false. After exit read while more. Start at zero for missed output. Use returned byte offsets. ' +
    'Back off at incomplete UTF-8. outputTruncated marks discarded bytes, outputRemoved an unavailable log. ' +
    'Use cancel:true with one selector. A withheld cancellation may have run. Call pc_job again to confirm. For pc_code use scriptOutput with cursor alone even without commands. ' +
    'Stop on outputError or outputRemoved. Otherwise join until more is false, then parse JSON.' + output + job,
}
// Pi describes the value received by the script, before MCP wrapping. Reuse the same
// titled failure object so a multi-tool api() answer declares its fields just once.
const outputs = { ...fileOutputs, ...jobOutputs } satisfies Record<Exclude<Tool, 'pc_code'>, z.ZodType>
const rejected = z.toJSONSchema(z.strictObject({ error: toolFailure }))
export const scriptTools = (Object.keys(schemas) as Tool[]).filter(name => name !== 'pc_code').map(name => ({
  name, namespace: 'ilson', description: descriptions[name],
  inputSchema: z.toJSONSchema(schemas[name], { io: 'input' }),
  outputSchema: { anyOf: [z.toJSONSchema(outputs[name]), rejected] },
}))

// Every hint is sent: ChatGPT stores a missing destructiveHint as true, also for a read-only tool.
const reading = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const changing = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
// A repeat with the same op has no further effect. A command can reach anything the PC can.
const annotations: Record<Tool, object> = {
  pc_code: { ...changing, idempotentHint: false, openWorldHint: true },
  pc_read: reading, pc_glob: reading, pc_grep: reading, pc_write: changing, pc_edit: changing,
  pc_exec: { ...changing, openWorldHint: true },
  pc_job: { ...changing, destructiveHint: false },
}

const agent = z.string().regex(agentPattern).describe('Your assigned agent id for this connection. It selects your folder and permissions.')
const selector = z.object({ agent })
const inputs = {
  pc_code: schemas.pc_code.extend({ agent }),
  pc_read: schemas.pc_read.extend({ agent }),
  pc_glob: schemas.pc_glob.extend({ agent }),
  pc_grep: schemas.pc_grep.extend({ agent }),
  pc_write: schemas.pc_write.extend({ agent }),
  pc_edit: schemas.pc_edit.extend({ agent }),
  pc_exec: z.strictObject({ ...schemas.pc_exec.options[0].shape, ...schemas.pc_exec.options[1].shape, agent }),
  pc_job: schemas.pc_job.extend({ agent }),
}

const tools = (Object.keys(inputs) as Tool[]).map(name => {
  const schema = z.toJSONSchema(inputs[name], { io: 'input' })
  // Some clients render only the branches of a top-level anyOf, hiding every
  // sibling property. Keep all nine fields visible and require exactly one pair.
  if (name === 'pc_exec') {
    schema.required = ['agent', 'op']
    schema.if = { required: ['script'] }
    schema.then = { required: ['shell'], not: { anyOf: [{ required: ['program'] }, { required: ['args'] }] } }
    schema.else = { required: ['program', 'args'], not: { required: ['shell'] } }
  }
  return { name, description: descriptions[name] + recovery(name), annotations: annotations[name], inputSchema: { ...schema, type: 'object' } as { type: 'object' } }
})

function result(value: object, isError = false, images: Png[] = []) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }, ...images], isError }
}

export function provide(engine: Agents, arrival: number, signal: AbortSignal): ToolProvider {
  return ({ server }, connection) => {
    server.registerCapabilities({ tools: {} })
    server.setRequestHandler('tools/list', () => ({ tools }))
    server.setRequestHandler('tools/call', async ({ params }) => {
      const tool = params.name as Tool
      // The dispatcher checks the grant before validating the remaining arguments.
      const parsed = selector.safeParse(params.arguments)
      const error = parsed.success ? undefined : failure(parsed.error)
      const { agent: _, ...args } = params.arguments ?? {}
      const session = params._meta?.['openai/session']
      const scope = typeof session === 'string' && session ? hash(session) : undefined
      const caller = scope?.slice(0, 12)
      const answer = await engine.call({ connection: connection.id, agent: parsed.success ? parsed.data.agent : '',
        tool, args, caller, scope, arrival, signal }, error)
      if (answer.ok) return result(answer.result, false, answer.images)
      const { ok, ...body } = answer
      return result(body, true)
    })
  }
}

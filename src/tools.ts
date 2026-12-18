import { verificationGuide } from './harness.ts'
import { z } from 'zod'
import type { Policy } from './policy-store.ts'
import type { Agents, Tool } from './agents.ts'
import { agentPattern } from './grants.ts'
import type { ToolProvider } from './router.ts'
import { failure, hash, schemas, toolFailure } from './worker/protocol.ts'
import { fileOutputs } from './worker/file-outputs.ts'
import { jobOutputs } from './worker/job-outputs.ts'
import type { Png } from './worker/images.ts'

const general = '\nRelative paths. 1 MiB/call. Check error.code. Back off on busy. '
const access = 'Owners can renew time expiry with agent id and op history. Other ends are permanent. ' +
  'denied means no change by this call. If blocked, report to whoever launched you and stop.'
const repeat = 'Lost reply, deadline or worker_lost or withheld may hide effects. On retry, keep the same op and arguments even after access returns. ' +
  'If you joined a running op, denied says nothing about its outcome. '
const jobAdvice = 'No requery for failed_to_start or for more:false with exited (code present), timed_out or cancelled. ' +
  'Otherwise check the returned job id with pc_job before choosing a new op. A start uses the op even on a nonzero exit. ' +
  'A refusal before launch leaves the op free. failed_to_start records a job without running the program. Correct with a new op. Inspect unknown first.'
const search = ' Globs ignore case. Use *, ?, ** across folders, {ts,tsx}, [a-z] or leading ! to exclude. ' +
  'Skips links, .git and inaccessible entries. .gitignore supports *, ?, **, # comments, ! negation, / anchors and trailing / for folders. No escapes or classes. ' +
  'Check stopReason. Follow nextCursor with the same query until null, even on empty pages. Single use. Restart if expired.'
const file = ' UTF-8 without NUL, 4 MiB before and after. On changed reread and recompute. On in_use check open handles.'
const job = ' Check status. Missing code is inconclusive. Exits including 126 are results. ' + jobAdvice
const output = ' Page combined output via nextCursor. tail previews [tailStart,tailEnd) of totalBytes. Cursors skip droppedRange [start,end). Caps may hide fields.'
const afterLoss = ' after a lost reply, deadline or worker_lost. '
const restart = 'Restart' + afterLoss
const inspect = repeat + 'Check paths on refused_path. Inspect files on unknown_outcome before retrying. '
const recovery: Record<Tool, string> = {
  pc_code: repeat + 'On unknown_outcome inspect the file or query pc_job by op. Retry reads and queries. ' + jobAdvice + ' ',
  pc_read: 'Check UTF-8 and NUL on not_text, path on refused_path. Retry reads' + afterLoss,
  pc_glob: restart, pc_grep: restart,
  pc_write: inspect, pc_edit: inspect,
  pc_exec: repeat + 'Check shell on unsupported. On unknown_outcome query pc_job by op. Command capacity can stay zero. ',
  pc_job: 'Repeat queries' + afterLoss,
}
const descriptions: Record<Tool, string> = {
  pc_code: 'Run a raw async JavaScript body on the PC: chain several steps in one request and return one filtered summary. ' +
    'Know the exact name and arguments? Call it without a lookup. Omit agent inside scripts. ' +
    'Inside: await tools.pc_read({path:"notes.txt"}); granted MCP tools and skills: await tools.mcp__group__name({op,input}). ' +
    'Check each result.error?.code before using it. Keep job for pc_job. Use Promise.all for independent reads. Changes serialize but may overlap reads. Await dependencies. ' +
    'Unsure? await findTools("what",{namespace,limit}) for names and hints or await listGroups() for granted groups. ' +
    'Hints use a? for optional fields, a:enum or a:const for restricted values, (a | b) for alternatives. ' +
    'For details or "check api(name)", await api(name) before calling. For core tools await api(). ' +
    'For granted screenshots show PNGs with image(r.images[0]), never return base64. For desktop snapshots use await uiDiff(current.value,previous?.value). Use fresh refs. ' +
    'The script has no op. Failure does not undo inner changes. After interruption inspect pc_job({review:true}). For long commands use pc_exec directly, then pc_job. For checks set track to source and test paths.\n' +
    'No Node, imports or network. For MCP status polls await sleep(1000), backing off to 5 s; one wait at a time, 1–10000 integer ms, inside the deadline. ' +
    'Use console.log(), text(), return JSON or exit(). store(key,value) and load(key) persist small nonsecret JSON per agent session on success. ' +
    'After a restart check recovery or await recovery() inside JS. Restart searches and refresh refs. For stateful MCP steps pass expectedSession from result.session. On session_lost recheck live state with a fresh op. ' +
    'Optional first line // @options: {"timeout_ms":100000,"max_output_tokens":12288,"compact_reads":true}\n' +
    'Default 100 s including waits, at most 115 s and 30 s computing. One script per agent, even identical overlapping scripts get busy. 256 MiB heap, up to 512 calls subject to receipt space. ' +
    'If truncated, use await readResult(scriptOutput) in a new script and filter {output?,value} locally. Check error. Above 16 pages or 512 KiB use pc_job pages. ' +
    'calls lists admitted calls in order with tool, durationMs, code and op if supplied within 256 UTF-16 units. ' +
    'compact_reads groups adjacent successful reads of the same file/search tool with count and summed durationMs. ' +
    'An ok means the tool answered. For pc_exec check status and code. If the value is lost, query pc_job by op.',
  pc_read: 'Read UTF-8 text or list folders.\nIncludes dotfiles. Read . before changes. Check folder and access if present. Stop on mismatch. Join text verbatim. Pass nextCursor as cursor until null. ' +
    'A final LF can leave endLine < totalLines at EOF. When partialLine is false, offset endLine + 1 with version also works for more. On changed reread. ' +
    'Over 64 MiB or 20,000 entries gives too_large. Directory cursors index fresh listings.',
  pc_glob: 'Find files by name.\n*.ts matches at any depth. src\\**\\*.ts starts under the search folder. Pass paths directly to pc_read.' + search,
  pc_grep: 'Search lines by literal text or JS regex (literal:false).\nHits give path and 1-based pc_read line. Missing before/after mean []. ' +
    'truncated marks clipped hits, contextTruncated clipped context. Check skippedLines (>1 MiB) and nonText paths per page. Keep hits before the first non-text line (NUL or bad UTF-8).' + search,
  pc_write: 'Create, replace or append verbatim text.\nCreate makes missing parents. Supply pc_read version as base except on create. ' +
    'Returns next version. Check createdFolders and omittedFolders on failure. Use pc_edit for targeted changes.' + file,
  pc_edit: 'Edit one file.\nFor multiple files, check:true on each first. If all return checked:true, repeat without check. No rollback.\nCopy whitespace, merge overlaps, keep targets unique. ' +
    'Preserves BOM and local line endings by default. Use exact:true for verbatim edits. Returns version plus optional replacements, ' +
    'firstChangedLine (pc_read offset) and diff at original UTF-16 offsets. Reread if truncated.' + file,
  pc_exec: 'Use op with program + args or shell + script.\nUse shell for .cmd/.bat and built-ins.\nNamed programs require root cwd. Git Bash allows 32,000 UTF-16 units. ' +
    'For checks set track to source and test paths. Rebuild after edits with a new op and produces for generated paths. Verify exit 0 and match on all tracked inputs and outputs. Unchanged outputs are unknown. match compares snapshots only. Test the rebuilt files. Wait 30 s, cap 100 s. Use waitSeconds:0 to submit, pc_job to collect.' + output + job,
  pc_job: 'List jobs or collect by job or op.\nAfter interruption use review:true. Page with cursor for edits and tracked jobs. Check exit codes and current states. Reread saved paths. For edits alone use edits:true.\nSet waitSeconds to wait (default 0, cap 100 s). ' +
    'Poll while running even if more is false. After exit read while more. Start at zero for missed output. Use returned byte offsets. ' +
    'Back off at incomplete UTF-8. outputTruncated marks discarded bytes, outputRemoved an unavailable log. ' +
    'Use cancel:true with one selector. A withheld cancellation may have run. Call pc_job again to confirm. For pc_code use scriptOutput with cursor alone even without commands. ' +
    'Stop on outputError or outputRemoved. Otherwise join until more is false, then parse JSON.' + output + job,
}
// Pi describes the value received by the script, before MCP wrapping. Reuse the same
// titled failure object so a multi-tool api() answer declares its fields just once.
const outputs = { ...fileOutputs, ...jobOutputs } satisfies Record<Exclude<Tool, 'pc_code'>, z.ZodType>
const rejected = z.toJSONSchema(z.strictObject({ error: toolFailure }))
// Pi reuses a named declaration only for the same schema object. Zod expands
// each occurrence, including the ones inside the job review union.
const declarations = new Map<string, object>()
function outputSchema(schema: z.ZodType) {
  return JSON.parse(JSON.stringify(z.toJSONSchema(schema)), (_, value) => {
    if (!value?.title) return value
    const key = JSON.stringify(value)
    if (!declarations.has(key)) declarations.set(key, value)
    return declarations.get(key)
  })
}
// Show the shared options once in Pi's TypeScript signature. The strict
// execution validator and the direct MCP input schema stay unchanged.
const { script, shell, ...shared } = schemas.pc_exec.options[0].shape
const { program, args } = schemas.pc_exec.options[1].shape
const execSignature = { allOf: [
  z.toJSONSchema(z.object(shared), { io: 'input' }),
  z.toJSONSchema(z.union([z.object({ script, shell }), z.object({ program, args })]), { io: 'input' }),
] }
export const scriptTools = (Object.keys(schemas) as Tool[]).filter(name => name !== 'pc_code').map(name => ({
  name, namespace: 'ilson', description: descriptions[name],
  inputSchema: z.toJSONSchema(schemas[name], { io: 'input' }),
  ...(name === 'pc_exec' && { overviewInput: execSignature }),
  outputSchema: { anyOf: [outputSchema(outputs[name]), rejected] },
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

const agent = z.string().regex(agentPattern).describe('Assigned agent id.')
const selector = z.object({ agent })
// Keep external registration tied to the explicitly annotated tools.
const tools = (Object.keys(annotations) as Tool[]).map(name => {
  const input = name === 'pc_exec'
    ? z.strictObject({ ...schemas.pc_exec.options[0].shape, ...schemas.pc_exec.options[1].shape, agent })
    : schemas[name].extend({ agent })
  const schema = z.toJSONSchema(input, { io: 'input' })
  // Some clients render only the branches of a top-level anyOf, hiding every
  // sibling property. Keep all fields visible and require exactly one pair.
  if (name === 'pc_exec') {
    schema.required = ['agent', 'op']
    schema.if = { required: ['script'] }
    schema.then = { required: ['shell'], not: { anyOf: [{ required: ['program'] }, { required: ['args'] }] } }
    schema.else = { required: ['program', 'args'], not: { required: ['shell'] } }
  }
  return { name, description: descriptions[name] + general + recovery[name] + access,
    annotations: annotations[name], inputSchema: { ...schema, type: 'object' } as { type: 'object' } }
})

function result(value: Record<string, unknown>, isError = false, images: Png[] = []) {
  const text = JSON.stringify(value)
  // Some clients synthesize a generic structured error when only text is
  // provided. Mirror the released body, never the worker's private result.
  // Avoid duplicating large script output, images and successful responses.
  return { content: [{ type: 'text' as const, text }, ...images], isError,
    ...(isError && Buffer.byteLength(text) <= 4096 && { structuredContent: value }) }
}

export function provide(engine: Agents, arrival: number, signal: AbortSignal, guide = () => verificationGuide, defaultAgent?:string, policy?:Policy): ToolProvider {
  return ({ server }, connection) => {
    server.registerCapabilities({ tools: {} })
    server.setRequestHandler('tools/list', () => {
      const text = guide()
      if (policy) {
        const hint = '\nConnection policy: '+policy.sandbox+', approvals: '+policy.approval+
          '. Omit agent to use "'+policy.agent+'". Relative paths start in project 1. Local absolute drive paths also accepted.'+
          ' For pending approval, stop and ask the owner to review, then retry identically.'+
          ' Read a project folder before changes. Apply owner-approved projectGuidance only under its source folder.'+
          ' projectGuidancePending means the owner can review AGENTS.md in Ilson under Connections > Project instructions. It grants no permissions.'
        return { tools:tools.map(tool=>{
          const input = tool.inputSchema as typeof tool.inputSchema & {required?:string[]}
          const schema = {...input,required:input.required?.filter(name=>name!=='agent')}
          return {...tool,inputSchema:schema,description:tool.description.replace('Relative paths. ','')+hint+
            (text && tool.name==='pc_code' ? '\n'+text : '')}
        }) }
      }
      // The ID is public to this connection, never its folder. Keep agent required
      // and honor an explicit, narrower assignment even in full-access mode.
      const hint = defaultAgent ? '\nFull access is enabled. Use agent "' + defaultAgent + '" unless assigned a different agent.' : ''
      return { tools: tools.map(tool => ({ ...tool, description: tool.description + hint +
        (text && tool.name === 'pc_code' ? '\n' + text : '') })) }
    })
    server.setRequestHandler('tools/call', async ({ params }) => {
      const tool = params.name as Tool
      // The dispatcher checks the grant before validating the remaining arguments.
      const parsed = selector.safeParse(policy && params.arguments?.agent===undefined
        ? {...params.arguments,agent:policy.agent} : params.arguments)
      const error = parsed.success ? undefined : failure(parsed.error)
      const { agent: _, ...args } = params.arguments ?? {}
      const session = params._meta?.['openai/session']
      // Preserve existing snapshots. A Codex thread can outlive its sessionId.
      const thread = params._meta?.threadId
      const scope = typeof session === 'string' && session ? hash(session)
        : typeof thread === 'string' && thread ? 'thread:' + hash(thread) : undefined
      const caller = scope?.replace(/^thread:/, '').slice(0, 12)
      const answer = await engine.call({ connection: connection.id, agent: parsed.success ? parsed.data.agent : '',
        tool, args, caller, scope, arrival, signal }, error)
      if (answer.ok) return result(answer.result, false, answer.images)
      const { ok, ...body } = answer
      return result(body, true)
    })
  }
}

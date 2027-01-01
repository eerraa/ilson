import { z } from 'zod'
import type { Tool } from './core/agents.ts'
import { agentPattern } from './grants.ts'
import { schemas, toolFailure } from './worker/protocol.ts'
import { fileOutputs } from './worker/file-outputs.ts'
import { jobOutputs } from './worker/job-outputs.ts'

const general = '\nRelative paths. 1 MiB/call. See error.code; back off on busy. '
const access = 'Owner renews only time expiry (same agent/op history); other ends permanent. ' +
  'denied: no effect by this call. Blocked? Stop; tell requester.'
const repeat = 'Lost reply/deadline/worker_lost/withheld may hide effects. If retrying, reuse op and arguments even after access returns. ' +
  'Joined running op? denied leaves outcome unknown. '
const jobAdvice = 'No requery: failed_to_start, or more:false with (exited with code, timed_out or cancelled). ' +
  'Else check job id via pc_job before a new op. Started commands use op regardless of code. Success only: status exited, code 0. ' +
  'refusal before launch leaves it free. failed_to_start: not run, note says why; fix with a new op. Inspect unknown first.'
const search = ' Globs ignore case: * and ? never cross /; ** does. {ts,tsx}, [a-z], leading ! excludes. ' +
  'Skip links, .git, inaccessible entries; .gitignore except escapes/classes. ' +
  'Check stopReason. Same query+nextCursor until null, even empty. Single use; restart if expired.'
const file = ' NUL-free UTF-8, 4 MiB before/after. changed: reread/recompute. in_use: check open handles.'
const job = ' Missing code is inconclusive. Exits including 126 are results. ' + jobAdvice
const output = ' Page combined output via nextCursor; tail: [tailStart,tailEnd) of totalBytes. Cursor skips droppedRange [start,end). Caps may omit fields.'
const afterLoss = ' on lost reply/deadline/worker_lost. '
const restart = 'Restart' + afterLoss
const inspect = repeat + 'refused_path: check paths. unknown_outcome: inspect files before retrying. '
const recovery: Record<Tool, string> = {
  pc_code: repeat + 'On unknown_outcome inspect the file or query pc_job by op. Retry reads and queries. ' + jobAdvice + ' ',
  pc_read: 'Check UTF-8 and NUL on not_text, path on refused_path. Retry reads' + afterLoss,
  pc_view: 'Retry reads' + afterLoss,
  pc_glob: restart, pc_grep: restart,
  pc_write: inspect, pc_edit: inspect,
  pc_exec: repeat + 'Check shell on unsupported. On unknown_outcome query pc_job by op. Command capacity can stay zero. ',
  pc_job: 'Repeat queries' + afterLoss,
}
// Both the tool description and its input tooltip are shown to callers.
const scriptPages = 'pc_code output: scriptOutput alone first, then add cursor only; no commands needed.'
const publishedInputs = { ...schemas, pc_job: schemas.pc_job.extend({
  scriptOutput: schemas.pc_job.shape.scriptOutput.describe(scriptPages),
}) }
const descriptions: Record<Tool, string> = {
  pc_code: 'Run an async JavaScript body on the PC; chain steps and return a filtered summary. ' +
    'Known name/args? Call without lookup. Omit agent inside scripts. ' +
    'await tools.pc_read({path:"notes.txt"}); granted MCP tools/skills: await tools.mcp__group__name({op,input}). ' +
    'Inside scripts, tools.* keeps original fields, even on replay. Returns: pc_read {text,version,nextCursor}, for a folder {entries:[{name,kind}],nextCursor}, pc_grep {matches:[{path,line,text}]}, ' +
    'pc_glob {files}, pc_exec {status,code,output,note}. Only mcp__ results have value; skills return value.text. ' +
    'Check each result.error?.code before use. Keep job for pc_job. Promise.all for independent reads; changes serialize but may overlap reads. Await dependencies. ' +
    'Unsure? await findTools("what",{namespace,limit}) for names/hints or await listGroups() for granted groups. ' +
    'Hints: a? optional, a:enum or a:const restricted, (a | b) alternatives. ' +
    'For details or "check api(name)", await api(name) before calling; await api() for core tools. ' +
    'Show granted PNGs with image(r.images[0]), not base64. Diff desktop snapshots: await uiDiff(current.value,previous?.value); use fresh refs. ' +
    'No script op or rollback. After interruption inspect pc_job({review:true}). For long commands use direct pc_exec then pc_job; track source and tests for checks.\n' +
    'No Node, imports or network. For MCP polls await sleep(1000), back off to 5 s. Wait one at a time, 1–10000 ms within deadline. ' +
    'console.log(), text(), return JSON or exit(). store(key,value)/load(key) keep small nonsecret JSON per agent session on success. ' +
    'On restart check recovery or await recovery(); restart searches, refresh refs. Stateful MCP: expectedSession from result.session. On session_lost recheck live state with a fresh op. ' +
    'First line option // @options: {"timeout_ms":100000,"max_output_tokens":12288,"compact_reads":false}\n' +
    'Default 100 s incl. waits; max 115 s, 30 s computing. Only identical overlapping scripts get busy. 256 MiB heap, up to 512 calls subject to receipt space. ' +
    'Return only needed parts. If truncated, in a new script await readResult(scriptOutput), check error, filter {output?,value}. Above 16 pages/512 KiB use pc_job pages. ' +
    'calls lists admitted calls in order with tool, durationMs, code and op within 256 UTF-16 units. ' +
    'By default, adjacent successful op-less reads of one file/search tool share count and summed durationMs; compact_reads:false disables grouping. ' +
    'Receipt code ok means only the tool answered. Check pc_exec status/code, or receipt command.status/exitCode. If value lost, query pc_job by op.',
  pc_read: 'Read UTF-8 text or list folders.\nIncludes dotfiles. Read . before changes. Check folder and access if present. Stop on mismatch. Join text verbatim. nextCursor:null ends; else pass as cursor. ' +
    'Final LF can leave endLine < totalLines at EOF. At a line boundary, offset endLine + 1 with version also works. Reread on changed. ' +
    'Over 64 MiB or 20,000 entries gives too_large. Directory cursors index fresh listings.',
  pc_view: 'View PNG, JPEG, WebP, GIF (first frame), AVIF, TIFF or SVG (no linked files or HTML).\nShow all or enlarge x,y,width,height. ' +
    'File/shown dimensions. Changed version = changed bytes. Result transparent:true means clear areas shown white. ' +
    'In scripts: image(r.images[0]), up to four. Over 64 MiB gives too_large.',
  pc_glob: 'Find files by name.\n*.ts matches at any depth. src\\**\\*.ts starts under the search folder. Pass files directly to pc_read.' + search,
  pc_grep: 'Search lines by literal text or JS regex (literal:false).\nmatches give path and 1-based pc_read line. Missing before/after mean []. ' +
    'truncated marks clipped hits, contextTruncated clipped context. Check skippedLines (>1 MiB) and nonText paths per page. Keep hits before the first non-text line (NUL or bad UTF-8).' + search,
  pc_write: 'Create, replace or append verbatim text.\nCreate makes missing parents. Only replace needs base, the pc_read version. ' +
    'Returns next version. Check createdFolders and omittedFolders on failure. Use pc_edit for targeted changes.' + file,
  pc_edit: 'Edit one file.\nFor multiple files use check:true on each. If all checked:true, repeat without check. No rollback.\nCopy whitespace, merge overlaps, keep targets unique. ' +
    'Preserves BOM/local line endings unless exact:true (verbatim). Returns version, optional replacements, ' +
    'firstChangedLine (pc_read offset) and diff at original UTF-16 offsets. Reread if truncated.' + file,
  pc_exec: 'Use op with program + args or shell + script.\nShell for .cmd/.bat and built-ins.\nNamed programs need root cwd. Git Bash: 32,000 UTF-16 units. ' +
    'For checks track source/tests. Rebuild after edits with new op and produces for generated paths. Verify exit 0 and match on all tracked inputs/outputs. Unchanged outputs are unknown. match compares snapshots only. Test the rebuilt files. Command exit ends remaining child processes; run servers as separate jobs. Wait 30 s, cap 100 s. Use waitSeconds:0 to submit, pc_job to collect.' + output + job,
  pc_job: 'List jobs or collect by job or op.\nAfter interruption use review:true. Page with cursor for edits and tracked jobs. Check exit codes and current states. Reread saved paths. For edits alone use edits:true.\nwaitSeconds defaults to 0, cap 100 s. ' +
    'Poll while running even if more is false. After exit read while more. Start at zero for missed output. Use returned byte offsets. ' +
    'Back off at incomplete UTF-8. outputTruncated marks discarded bytes, outputRemoved an unavailable log. ' +
    'cancel:true takes one selector. A withheld cancellation may have run. Call pc_job again to confirm. ' + scriptPages + ' ' +
    'Stop on outputError or outputRemoved. Otherwise join until more is false, then parse JSON.' + output + job,
}
// These hints describe direct MCP only, not the values or signatures inside pc_code.
const jobFields = ' If droppedBytes:0, absent keptBytes = reported totalBytes. Exited with code omits timeoutSeconds.'
export const directAnswerHints: Partial<Record<Tool, string>> = {
  pc_read: ' File pages omit partialLine:false.',
  pc_grep: ' Consecutive hits may share {path,hits:[{line,text,...}]}; expand in order. Use linesCut if present, else skippedLines.length if supplied.',
  pc_edit: ' Detailed edits omit normalized (= !exact) and false truncated/bomPreserved.',
  pc_exec: jobFields,
  pc_job: jobFields + ' Exited list rows with code also omit elapsedSeconds, shell and shellVersion.',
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
  inputSchema: z.toJSONSchema(publishedInputs[name], { io: 'input' }),
  ...(name === 'pc_exec' && { overviewInput: execSignature }),
  outputSchema: { anyOf: [outputSchema(outputs[name]), rejected] },
}))

// Every hint is sent: ChatGPT stores a missing destructiveHint as true, also for a read-only tool.
const reading = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const changing = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
// A repeat with the same op has no further effect. A command can reach anything the PC can.
const annotations: Record<Tool, object> = {
  pc_code: { ...changing, idempotentHint: false, openWorldHint: true },
  pc_read: reading, pc_view: reading, pc_glob: reading, pc_grep: reading, pc_write: changing, pc_edit: changing,
  pc_exec: { ...changing, openWorldHint: true },
  pc_job: { ...changing, destructiveHint: false },
}

const agent = z.string().regex(agentPattern)
// Keep external registration tied to the explicitly annotated tools.
export const tools = (Object.keys(annotations) as Tool[]).map(name => {
  const input = name === 'pc_exec'
    ? z.strictObject({ ...schemas.pc_exec.options[0].shape, ...schemas.pc_exec.options[1].shape, agent })
    : publishedInputs[name].extend({ agent })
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

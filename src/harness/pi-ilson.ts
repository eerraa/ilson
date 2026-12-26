// Bind Pi to one authenticated Ilson connection and one grant. The caller supplies
// its MCP transport. The bridge has no credential store or command runner of its own.
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { piGuidance } from './pi-guidance.ts'
import { z } from 'zod'
import { hash, schemas } from '../worker/protocol.ts'
import type { Tool } from '../core/agents.ts'

// The fourth argument is the SDK's tool call ID, a trusted local value. It is never
// part of the tool arguments, so a model cannot choose it.
type Rpc = (method: string, params: object, signal?: AbortSignal, toolCallId?: string) => Promise<unknown>
const listing = z.object({ tools: z.array(z.object({
  name: z.string(), description: z.string(), inputSchema: z.looseObject({
    properties: z.record(z.string(), z.unknown()), required: z.array(z.string()).optional(),
  }),
})) })
const response = z.object({ isError: z.boolean().optional(), content: z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
])) })
export async function ilsonTools(rpc: Rpc, agent: string, allow: readonly Tool[]): Promise<ToolDefinition[]> {
  const { tools } = listing.parse(await rpc('tools/list', {}))
  return allow.map(name => {
    const tool = tools.find(t => t.name === name)
    if (!tool || !Object.hasOwn(schemas, name)) throw new Error('Missing Ilson tool')
    const { properties, required, $schema, ...rest } = tool.inputSchema
    const { agent: selector, ...args } = properties
    if (!selector) throw new Error('Missing grant selector')
    return {
      name, label: name, description: tool.description, ...piGuidance(name),
      parameters: { ...rest, properties: args, required: required?.filter(k => k !== 'agent') } as ToolDefinition['parameters'],
      async execute(toolCallId, params, signal) {
        const result = response.parse(await rpc('tools/call', { name, arguments: { ...params as object, agent } }, signal, toolCallId))
        const first = result.content[0]
        if (first?.type !== 'text') throw new Error('Missing Ilson result')
        if (result.isError) throw new Error(first.text)
        return { content: result.content, details: JSON.parse(first.text) }
      },
    }
  })
}

type Build = { op: string, job: string, required: readonly string[], artifacts: readonly string[] }

// Pin both jobs directly: a check can have no buildWarning once the producer
// falls outside the last 32 declarations. Never substitute a newer build.
export async function checkEvidence(rpc: Rpc, agent: string, op: string, job: string, required: readonly string[], build?: Build) {
  // Tool binding does not need the job validators. Load them before taking the live snapshot.
  const { jobOutputs } = await import('../worker/job-outputs.ts')
  const missing = { revision: '', op, status: 'missing' as const }

  function complete(files?: { path: string, version?: string, state: string }[]) {
    return !!files?.length && new Set(files.map(f => f.path)).size === files.length &&
      files.every(f => f.path && f.state === 'match' && /^[0-9a-f]{64}$/.test(f.version ?? ''))
  }

  async function snapshot(operation: string, id: string, paths: readonly string[]) {
    const reply = response.parse(await rpc('tools/call', { name: 'pc_job', arguments: { agent, op: operation, waitSeconds: 0 } }))
    const text = reply.content[0]
    if (reply.isError || text?.type !== 'text') return { ...missing, status: 'blocked' as const }
    let result
    try { result = jobOutputs.pc_exec.parse(JSON.parse(text.text)) }
    catch (error) {
      if (!build) throw error
      return missing
    }
    if (result.job !== id || (build && (!id || !operation))) return missing
    if (result.interrupted || result.status === 'unknown' || result.status === 'running')
      return { ...missing, status: 'interrupted' as const }
    if (result.status !== 'exited' || result.code !== 0) return { ...missing, status: 'failed' as const }
    const { inputs, outputs } = result
    const files = inputs?.files
    if (!paths?.length || !files || inputs.state !== 'match' || inputs.buildWarning ||
        (outputs && outputs.state !== 'match') || paths.some(path => !files.some(f => f.path === path && f.state === 'match')))
      return missing
    if (build && (result.truncated || !complete(files) || (outputs && !complete(outputs.files)))) return missing
    return { status: 'matched' as const, op: operation, job: id, required: paths, inputs: files, outputs: outputs?.files }
  }

  // A grant can admit just one call at a time. Never make one receipt block the other.
  const check = await snapshot(op, job, required)
  const producer = build && await snapshot(build.op, build.job, build.required)
  if (check.status !== 'matched' || (producer && producer.status !== 'matched')) {
    // A check's warning must not hide a failed or interrupted build.
    const status = (['blocked', 'interrupted', 'failed'] as const).find(s => check.status === s || producer?.status === s)
    return status ? { ...missing, status } : missing
  }
  if (build && (!build.artifacts?.length || build.op === op || build.job === job || build.artifacts.some(path => {
    const version = producer?.outputs?.find(f => f.path === path)?.version
    return !version || version !== check.inputs.find(f => f.path === path)?.version
  }))) return missing
  const revision = hash(JSON.stringify(build ? { producer, artifacts: build.artifacts, check } : check.inputs))
  return { revision, checked: revision, op, status: 'passed' as const }
}

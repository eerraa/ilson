// Bind Pi to one authenticated Ilson connection and one grant. The caller supplies
// its MCP transport. The bridge has no credential store or command runner of its own.
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { z } from 'zod'
import { hash, schemas } from './worker/protocol.ts'
import type { Tool } from './agents.ts'

type Rpc = (method: string, params: object, signal?: AbortSignal) => Promise<unknown>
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
      name, label: name, description: tool.description,
      parameters: { ...rest, properties: args, required: required?.filter(k => k !== 'agent') } as ToolDefinition['parameters'],
      async execute(_, params, signal) {
        const result = response.parse(await rpc('tools/call', { name, arguments: { ...params as object, agent } }, signal))
        const first = result.content[0]
        if (first?.type !== 'text') throw new Error('Missing Ilson result')
        if (result.isError) throw new Error(first.text)
        return { content: result.content, details: JSON.parse(first.text) }
      },
    }
  })
}

// Pin the job ID returned to the host by the assigned check. A successful command
// selected by the model is not a substitute for it. A compact receipt may lack files.
export async function checkEvidence(rpc: Rpc, agent: string, op: string, job: string, required: readonly string[]) {
  // Tool binding does not need the job validators. Load them before taking the live snapshot.
  const { jobOutputs } = await import('./worker/job-outputs.ts')
  const reply = response.parse(await rpc('tools/call', { name: 'pc_job', arguments: { agent, op, waitSeconds: 0 } }))
  const text = reply.content[0]
  const missing = { revision: '', op, status: 'missing' as const }
  if (reply.isError || text?.type !== 'text') return { ...missing, status: 'blocked' as const }
  const result = jobOutputs.pc_exec.parse(JSON.parse(text.text))
  if (job !== result.job) return missing
  if (result.interrupted || result.status === 'unknown' || result.status === 'running')
    return { ...missing, status: 'interrupted' as const }
  if (result.status !== 'exited' || result.code !== 0) return { ...missing, status: 'failed' as const }
  const { inputs, outputs } = result
  const files = inputs?.files
  if (!required.length || !files || inputs.state !== 'match' || inputs.buildWarning ||
      (outputs && outputs.state !== 'match') || required.some(path => !files.some(f => f.path === path && f.state === 'match')))
    return missing
  const revision = hash(JSON.stringify(files))
  return { revision, checked: revision, op, status: 'passed' as const }
}

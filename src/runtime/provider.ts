import { z } from 'zod'
import { codeNotes, workingGuide } from '../core/connection-guide.ts'
import type { Policy } from '../core/policy-store.ts'
import type { Agents, Tool } from '../core/agents.ts'
import type { ToolProvider } from './router.ts'
import type { ChangedNotes } from './changed-notes.ts'
import { projectAnswer } from './answer.ts'
import { agentPattern } from '../grants.ts'
import { directAnswerHints, tools } from '../tools.ts'
import { failure, hash } from '../worker/protocol.ts'
import type { Picture } from '../worker/images.ts'

const selector = z.object({ agent: z.string().regex(agentPattern) })

function result(value: Record<string, unknown>, isError = false, images: Picture[] = []) {
  const text = JSON.stringify(value)
  // Some clients synthesize a generic structured error when only text is
  // provided. Mirror the released body, never the worker's private result.
  // Avoid duplicating large script output, images and successful responses.
  return { content: [{ type: 'text' as const, text }, ...images], isError,
    ...(isError && Buffer.byteLength(text) <= 4096 && { structuredContent: value }) }
}

export function provide(engine: Agents, arrival: number, signal: AbortSignal, guide = () => workingGuide, defaultAgent?:string, policy?:Policy,
                        skills?:()=>Promise<string>, changed?:ChangedNotes): ToolProvider {
  return ({ server }, connection) => {
    const access = policy ? policy.sandbox+', approvals: '+policy.approval+'. Project 1-relative or local drive-absolute paths.' : ''
    // What pc_code's description ends with. All of it follows the owner's settings.
    const notes = (index = '') => policy ? '\nConnection policy: '+access+
      // The refusal itself says how a pending approval goes on, so one tool is enough to announce it.
      ' Pending approval? Ask owner; retry unchanged only if approved.'+codeNotes(guide(),true,index) : codeNotes(guide(),false)
    server.registerCapabilities({ tools: {} })
    server.setRequestHandler('tools/list', async () => {
      // A skill list that cannot be read must not hide the tools.
      const text = notes(await skills?.().catch(() => ''))
      changed?.listed(connection.id, text)
      if (policy) {
        return { tools:tools.map(tool=>{
          // The policy is the only agent of the connection. A model that sees the field fills in the ID it has elsewhere.
          const input = tool.inputSchema as typeof tool.inputSchema & {required?:string[], properties:Record<string,unknown>}
          const {agent:_, ...properties} = input.properties
          const schema = {...input,properties,required:input.required?.filter(name=>name!=='agent')}
          return {...tool,inputSchema:schema,description:(tool.description + (directAnswerHints[tool.name] ?? '')).replace('Relative paths. ','').replace('Omit agent inside scripts. ','')+
            (tool.name==='pc_code' ? text : '\n'+access)}
        }) }
      }
      // The ID is public to this connection, never its folder. Keep agent required
      // and honor an explicit, narrower assignment even in full-access mode.
      const hint = defaultAgent ? '\nFull access; agent ' + defaultAgent + ' if unassigned.' : ''
      return { tools: tools.map(tool => ({ ...tool, description: tool.description + (directAnswerHints[tool.name] ?? '') + hint +
        (tool.name === 'pc_code' ? text : '') })) }
    })
    server.setRequestHandler('tools/call', async ({ params }) => {
      const tool = params.name as Tool
      const named = params.arguments?.agent
      // Nothing runs under a name that is not there. A client with an older tool list still sends one, such as its own ID elsewhere.
      const foreign = !!policy && named!==undefined && !engine.known(connection.id,named)
      // The dispatcher checks the grant before validating the remaining arguments.
      const parsed = selector.safeParse(policy && (named===undefined || foreign) ? {agent:policy.agent} : params.arguments)
      const error = !parsed.success ? failure(parsed.error) : foreign
        ? {code:'invalid' as const,message:'agent: this connection has no agent of that name. Nothing was run. Repeat the call without agent.'} : undefined
      const { agent: _, ...args } = params.arguments ?? {}
      const { 'openai/session': session, windowId: window, threadId: thread } = params._meta ?? {}
      // All workers of a Dot come with the session of its one conversation. The window tells them apart: <thread>:<count>, where only
      // the count moves when a worker's context is shortened. OpenAI documents the session, not the window, so it may be missing.
      const worker = typeof window === 'string' && window ? '\n' + window.replace(/:\d+$/, '') : ''
      // A Codex thread can outlive its sessionId.
      const scope = typeof session === 'string' && session ? hash(session + worker)
        : typeof thread === 'string' && thread ? 'thread:' + hash(thread) : undefined
      const caller = scope?.replace(/^thread:/, '').slice(0, 12)
      // For the log alone. Madang gets the same window with a worker's mail and marks the worker the same way (threadMark in its
      // src/dot/activity.mts), which is how its owner sees what that worker does here.
      const mark = worker ? hash(worker).slice(0, 12) : undefined
      const answer = await engine.call({ connection: connection.id, agent: parsed.success ? parsed.data.agent : '',
        tool, args, caller, mark, scope, arrival, signal }, error)
      if (answer.ok) {
        const body = projectAnswer(tool, answer.result)
        // News about settings must never cost a finished call its result.
        return result(await changed?.attach(connection.id, scope, body, async () => notes(await skills?.())).catch(() => body) ?? body, false, answer.images)
      }
      const { ok, ...body } = answer
      return result(body, true)
    })
  }
}

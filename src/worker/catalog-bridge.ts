// Run only as a fixed named program. Never interpret caller input as a server
// address, path to an executable or a previously unapproved skill root.
import { readManifest, validateFormat } from './catalog-binding.ts'
import type { ServerSlot } from './mcp-runtime.ts'
import type { Png } from './images.ts'

export async function dispatch(args: string[], slot?: ServerSlot, images?: Png[]) {
  if (args.length !== 3 || args[2]!.length > 8192) throw new Error('Invalid request')
  const manifest = readManifest(args[0]!, args[1]!)
  validateFormat(manifest)
  const request = JSON.parse(args[2]!)
  const guarded = Object.hasOwn(request ?? {}, 'expectedSession')
  if (!request || Object.keys(request).sort().join(',') !== (guarded ? 'expectedSession,input,name,namespace' : 'input,name,namespace') ||
      (guarded && (typeof request.expectedSession !== 'string' || !request.expectedSession)) ||
      typeof request.name !== 'string' || typeof request.namespace !== 'string' ||
      !request.input || typeof request.input !== 'object' || Array.isArray(request.input)) {
    throw new Error('Invalid request')
  }
  for (const { source, entries, live } of manifest.servers) {
    const entry = entries.find(e => e.namespace === request.namespace && e.name === request.name)
    if (entry) {
      const { callMcp } = await import('./mcp-runtime.ts')
      // No await between the check and withServer selecting the existing client.
      if (guarded && (!source.reuse || request.expectedSession !== slot?.current?.session)) {
        throw new SessionLost()
      }
      return callMcp(source, entry, request.input, slot, images, args[1]!, live)
    }
  }
  if (guarded) throw new Error('Unexpected session')
  for (const bundle of manifest.bundles) {
    const entry = bundle.entries.find(e => e.namespace === request.namespace && e.name === request.name)
    if (entry) {
      const { readSkill } = await import('./skill-runtime.ts')
      return readSkill(bundle, entry, request.input)
    }
  }
  throw new Error('Unavailable tool')
}

class SessionLost extends Error {}

export async function response(args: string[], slot?: ServerSlot) {
  try {
    const images: Png[] = []
    const value = await dispatch(args, slot, images)
    if (value === undefined) throw new Error('No result')
    return { code: 0, json: JSON.stringify({ value, session: slot?.current?.session, ...(images.length && { images }) }) }
  } catch (err) {
    if (err instanceof SessionLost) return { code: 1, keep: !!slot?.current, json: JSON.stringify({
      error: { code: 'session_lost', message: 'MCP session unavailable. Tool was not called. Recheck live state with a new op.' },
    }) }
    // stdout and stderr share the job log. Do not forward diagnostics or host paths.
    const code = err && typeof err === 'object' && 'code' in err ? err.code : null
    const safe = typeof code === 'string' && ['changed', 'not_text', 'too_large', 'refused_path', 'invalid',
      'mcp_failed', 'tool_error', 'unsupported', 'deadline'].includes(code)
    return { code: 1, json: JSON.stringify({ error: { code: safe ? code : 'catalog_failed',
      message: 'Catalog request failed. Effects may have occurred. Inspect the job before another action.' } }) }
  }
}

if (import.meta.main) {
  const { code, json } = await response(process.argv.slice(2))
  process.stdout.write(json)
  process.exitCode = code
}

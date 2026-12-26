// Run only as a fixed named program. Never interpret caller input as a server
// address, path to an executable or a previously unapproved skill root.
import { text } from 'node:stream/consumers'
import { readManifest, validateFormat } from './catalog-binding.ts'
import { CallError } from './call-error.ts'
import type { ServerSlot } from './mcp-runtime.ts'
import type { Png } from './images.ts'

export async function dispatch(args: string[], slot?: ServerSlot, images?: Png[]) {
  if (args.length !== 3) throw new Error('Invalid request')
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
        throw new CallError('MCP session unavailable. Tool was not called. Recheck live state with a new op.', 'session_lost', true)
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

export async function response(args: string[], slot?: ServerSlot) {
  try {
    const images: Png[] = []
    const value = await dispatch(args, slot, images)
    if (value === undefined) throw new Error('No result')
    return { code: 0, json: JSON.stringify({ value, session: slot?.current?.session, ...(images.length && { images }) }) }
  } catch (err) {
    // stdout and stderr share the job log. Only these two kinds are written for a script: our own fail() is no Error.
    const told = err instanceof CallError || (!!err && typeof err === 'object' && !(err instanceof Error) && 'code' in err && 'message' in err)
    return { code: 1, keep: err instanceof CallError && err.keep && !!slot?.current, json: JSON.stringify({ error: told
      ? { code: err.code, message: err.message }
      : { code: 'catalog_failed', message: 'Catalog request failed. Effects may have occurred. Inspect the job before another action.' } }) }
  }
}

if (import.meta.main) {
  const [file, digest, ...extra] = process.argv.slice(2)
  const { code, json } = await response([file!, digest!, ...(extra.length ? extra : [await text(process.stdin)])])
  process.stdout.write(json)
  process.exitCode = code
}

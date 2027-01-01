import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { readManifest } from './catalog-binding.ts'
import { isCatalogProgram } from './catalog-program.ts'
import type { Args, Config } from './protocol.ts'

// Only a fixed catalog registration is eligible. Unknown requests still go to
// the one-shot bridge, which performs its own checks and reports the refusal.
export function catalogTarget(config: Config, args: Args<'pc_exec'>) {
  if (config.commands === 'none' || !('program' in args) || !args.program.startsWith('catalog-') ||
      args.args.length !== 1) return
  const binding = config.programs.find(p => p.name === args.program)
  if (!binding || !isCatalogProgram(binding)) return
  try {
    const request = args.args[0]!
    const { namespace, name } = JSON.parse(request)
    const path = binding.args[1]!, digest = binding.args[2]!
    const manifest = readManifest(path, digest)
    const groups = [...manifest.bundles, ...manifest.servers]
    const group = groups.find(g => g.entries.some(e => e.namespace === namespace && e.name === name))
    if (!group) return
    const label = namespace + '.' + name
    if ('source' in group && group.source.reuse !== true) return { label }
    const idleSeconds = ('source' in group ? group.source.idleSeconds : undefined) ?? 30
    if (!Number.isInteger(idleSeconds) || idleSeconds < 1 || idleSeconds > 600) return
    return { label, reusable: { key: JSON.stringify([binding.name, digest, namespace]), path, digest, request, idleSeconds,
      http: 'source' in group && 'http' in group.source } }
  } catch { return }
}

type Target = NonNullable<NonNullable<ReturnType<typeof catalogTarget>>['reusable']>
type Host = ChildProcessWithoutNullStreams
type Idle = { child: Host, expiry: NodeJS.Timeout, http: boolean }

// A local server ends with its host. An HTTP server is elsewhere: the host first gets a moment to end the session there.
function retire(child: Host, http: boolean) {
  if (!http) return void child.kill()
  child.stdin.end()
  const late = setTimeout(() => child.kill(), 3000)
  child.once('close', () => clearTimeout(late))
}

// Private to a single agent worker. A busy process never serves a second job.
// Killing its Windows launcher therefore cancels exactly one in-flight request.
export class CatalogPool {
  idle = new Map<string, Idle>()
  async take(target: Target, launcher: string, options: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const parked = this.idle.get(target.key)
    if (parked) {
      clearTimeout(parked.expiry)
      this.idle.delete(target.key)
      if (!parked.child.killed && parked.child.exitCode === null && parked.child.stdin.writable) return parked.child
      parked.child.kill()
    }
    const child = spawn(launcher, [...options, '--', process.execPath, join(import.meta.dirname, 'catalog-host.ts'),
      target.path, target.digest], { cwd, env, windowsHide: true })
    child.stderr.resume()
    const stop = () => { child.kill() }
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    child.stderr.on('error', stop)
    child.on('error', stop)
    child.once('close', () => {
      const item = this.idle.get(target.key)
      if (item?.child === child) {
        clearTimeout(item.expiry)
        this.idle.delete(target.key)
      }
    })
    await once(child, 'spawn')
    return child
  }

  park({ key, idleSeconds, http }: Target, child: Host) {
    if (child.killed || child.exitCode !== null) return
    if (this.idle.has(key)) return retire(child, http)
    if (this.idle.size >= 2) {
      const oldest = this.idle.entries().next().value!
      clearTimeout(oldest[1].expiry)
      this.idle.delete(oldest[0])
      retire(oldest[1].child, oldest[1].http)
    }
    const expiry = setTimeout(() => {
      this.idle.delete(key)
      retire(child, http)
    }, idleSeconds * 1000)
    this.idle.set(key, { child, expiry, http })
  }

  run(target: Target, child: Host, job: string, ms: number, drain: (data: Buffer) => void, finish: (code: number | null) => void) {
    const chunks: Buffer[] = []
    let bytes = 0
    const lost = () => finish(null)
    child.once('close', lost)
    const receive = (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 1024 * 1024 + 512) return void child.kill()
      chunks.push(chunk)
      if (chunk.indexOf(10) < 0) return
      const frame = Buffer.concat(chunks)
      const header = job.length + 3
      const prefix = frame.subarray(0, header).toString()
      if (frame.indexOf(10) !== bytes - 1 ||
          ![0,1,2].some(n => prefix === job + '\t' + n + '\t')) return void child.kill()
      child.stdout.off('data', receive)
      child.off('close', lost)
      const code = frame[job.length + 1]! - 48
      drain(frame.subarray(header, -1))
      finish(code === 2 ? 1 : code)
      if (code === 1) retire(child, target.http)
      else this.park(target, child)
    }
    child.stdout.on('data', receive)
    child.stdin.write(JSON.stringify([job, target.request, ms]) + '\n')
  }
}

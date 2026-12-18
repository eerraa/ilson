// Trusted, local entry point. The worker never supplies paths, grant identity or the check policy.
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { createPiBridge, type Exchange } from './pi-bridge.ts'
import { checkEvidence, ilsonTools } from './pi-ilson.ts'
import { openPiWorkflow } from './pi.ts'
import { load } from './worker/files.ts'
import { identity, tempPrefix, walk } from './worker/paths.ts'
import { hash, requestBytes } from './worker/protocol.ts'

type Workflow = Parameters<typeof openPiWorkflow>[0]
type Rpc = Parameters<typeof ilsonTools>[0]
type Check = { op: string, job: string, required: readonly string[], build?: Parameters<typeof checkEvidence>[5] }
type Task = Pick<Workflow, 'cwd' | 'privateDir' | 'effort' | 'followUps' | 'restricted' | 'allowDelegation'> & {
  rpc: Rpc
  agent: string
  generation: string
  task: string
  allow: Parameters<typeof ilsonTools>[2]
  // Return false when either grant is no longer current.
  authorized(): boolean
  deadline: number
  exchangeDir: string
  resume?: string
} & ({ check(): Check | undefined, evidence?: never } | { evidence: Workflow['evidence'], check?: never })

function directory(path: string) {
  const root = resolve(path)
  if (realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) throw new Error('Expected a canonical directory')
  return root
}

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

// Use an empty, dedicated Ilson grant for each attachment. Never replace a peer file.
// Publish the turn last so a reader only sees complete packets and image references.
function mailbox(root: string, guard: () => void, requestedProfile: Task['effort']) {
  const box = { root, rootId: identity(lstatSync(root, { bigint: true })) }
  if (readdirSync(root).length) throw new Error('Expected an empty exchange directory')
  function publish(name: string, data: string) {
    guard()
    walk(box, '.')
    const tmp = join(root, tempPrefix + randomUUID())
    writeFileSync(tmp, data, { flag: 'wx' })
    try { linkSync(tmp, join(root, name)) } finally { unlinkSync(tmp) }
  }
  let step = 0, base: string | undefined
  let previous: string[] = [], header = ''
  const exchange: Exchange = async ({ id, instructions, tools, messages }, signal) => {
    signal?.throwIfAborted()
    const digests = messages.map(message => hash(JSON.stringify(message)))
    let keep = 0
    while (keep < previous.length && previous[keep] === digests[keep]) keep++
    const delta = structuredClone(messages.slice(keep))
    const images: string[] = []
    for (const message of delta) {
      if (!Array.isArray(message.content)) continue
      for (const part of message.content) {
        if (part.type !== 'image') continue
        const path = 'view-' + step + '-' + images.length + '.txt'
        publish(path, part.data.match(/.{1,4096}/g).join('\n'))
        part.path = path
        part.sha256 = hash(Buffer.from(part.data, 'base64'))
        delete part.data
        images.push(path)
      }
    }
    const meta = hash(JSON.stringify([instructions, tools]))
    const reply = 'reply-' + step + '.json'
    publish('turn-' + step + '.json', JSON.stringify({ step, id, base, keep, requestedProfile,
      ...(meta === header ? {} : { instructions, tools }), messages: delta, images }))
    header = meta
    previous = digests
    base = id
    step++
    // Only poll the same reply. Never repeat an exchange, command, edit or model request.
    for (let wait = 100; ; wait = Math.min(1000, wait * 2)) {
      signal?.throwIfAborted()
      guard()
      walk(box, '.')
      if (lstatSync(join(root, reply), { throwIfNoEntry: false })) {
        const result = JSON.parse(load(walk(box, reply), requestBytes).text)
        guard()
        return result
      }
      await pause(wait, undefined, { signal })
    }
  }
  function finish(status: string) {
    publish('turn-' + step + '.json', JSON.stringify({ step, base, closed: true, status }))
    step++
  }
  return { exchange, finish }
}

export async function openIlsonTask(options: Task) {
  const { agent, generation, task, deadline, effort, followUps, restricted, allowDelegation, resume } = options
  const allow = [...options.allow]
  const guard = () => {
    if (!Number.isSafeInteger(deadline) || Date.now() >= deadline || options.authorized() !== true)
      throw new Error('Ilson task authorization ended')
  }
  guard()
  if (![agent, generation, task].every(value => value.trim())) throw new Error('Missing task identity')
  const cwd = directory(options.cwd), privateDir = directory(options.privateDir), box = directory(options.exchangeDir)
  const dirs = [cwd, privateDir, box]
  if (dirs.some((a, i) => dirs.some((b, j) => i !== j && contains(a, b)))) throw new Error('Overlapping task folders')
  const scope = JSON.stringify([agent, generation, task, allow, effort, !!restricted, !!allowDelegation])
  const rpc: Rpc = async (...args) => {
    guard()
    const result = await options.rpc(...args)
    guard()
    return result
  }
  const tools = await ilsonTools(rpc, agent, allow)
  const { exchange, finish } = mailbox(box, guard, effort)
  if (resume !== undefined && (basename(resume) !== resume || !/^[\w.-]+\.jsonl$/.test(resume) ||
      !lstatSync(join(privateDir, resume)).isFile() || dirname(realpathSync.native(join(privateDir, resume))) !== privateDir))
    throw new Error('Invalid session file')
  const history = resume === undefined ? SessionManager.create(cwd, privateDir)
    : SessionManager.open(join(privateDir, resume), privateDir)
  const branch = history.getBranch()
  if (resume !== undefined && !branch.length) throw new Error('Missing session history')
  const prior = branch.flatMap(e => e.type === 'message' && e.message.role === 'assistant'
    ? e.message.content.flatMap(p => p.type === 'toolCall' ? [p.id] : []) : [])
  const flow = await openPiWorkflow({
    cwd, privateDir, history, scope, tools, effort, followUps, restricted, allowDelegation, enabled: true,
    receive: createPiBridge(exchange, prior),
    async evidence(answer) {
      guard()
      const pin = options.check?.()
      const result = options.evidence ? await options.evidence(answer)
        : pin ? await checkEvidence(rpc, agent, pin.op, pin.job, pin.required, pin.build)
        : { status: 'missing' as const, revision: '' }
      guard()
      return result
    },
  })
  async function run(prompt: string) {
    guard()
    const result = await flow.run(prompt)
    finish(result.status)
    return result
  }
  return { run, compact: flow.compact, filename: basename(history.getSessionFile()!),
    abort: () => flow.session.abort(), dispose: () => flow.session.dispose() }
}

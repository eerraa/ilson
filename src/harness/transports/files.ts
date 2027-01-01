import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { load } from '../../worker/files.ts'
import { identity, tempPrefix, walk } from '../../worker/paths.ts'
import { hash, requestBytes } from '../../worker/protocol.ts'
import type { Exchange } from '../pi-bridge.ts'
import { turnAssembler, type TurnFixed } from './pi-turns.ts'

// Use an empty, dedicated Ilson grant for each attachment. Never replace a peer file.
// Publish the turn last so a reader only sees complete packets and image references.
export function mailbox(root: string, guard: () => void, fixed: TurnFixed) {
  const { requestedProfile, requestedModel } = fixed
  const box = { root, rootId: identity(lstatSync(root, { bigint: true })) }
  if (readdirSync(root).length) throw new Error('Expected an empty exchange directory')
  function publish(name: string, data: string) {
    guard()
    walk(box, '.')
    const tmp = join(root, tempPrefix + randomUUID())
    writeFileSync(tmp, data, { flag: 'wx' })
    try { linkSync(tmp, join(root, name)) } finally { unlinkSync(tmp) }
  }
  const turns = turnAssembler(fixed)
  const exchange: Exchange = async (packet, signal) => {
    signal?.throwIfAborted()
    const turn = turns.build(packet)
    const { step } = turn
    const delta = turn.messages as { content?: unknown }[]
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
    const reply = 'reply-' + step + '.json'
    publish('turn-' + step + '.json', JSON.stringify(turn.fields(delta, { images })))
    turn.commit()
    // Only poll the same reply. Never repeat an exchange, command, edit or model request.
    for (let wait = 100; ; wait = Math.min(1000, wait * 2)) {
      signal?.throwIfAborted()
      guard()
      walk(box, '.')
      if (lstatSync(join(root, reply), { throwIfNoEntry: false })) {
        const result = JSON.parse(load(walk(box, reply), requestBytes).text)
        guard()
        if (requestedModel && (result.acceptedModel !== requestedModel || result.acceptedProfile !== requestedProfile))
          throw new Error('Peer did not accept the requested model and profile')
        return result
      }
      await pause(wait, undefined, { signal })
    }
  }
  function finish(status: string) {
    const { step, base } = turns.close()
    publish('turn-' + step + '.json', JSON.stringify({ step, base, closed: true, status }))
  }
  return { exchange, finish }
}

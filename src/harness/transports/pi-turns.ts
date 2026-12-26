// Pure request assembly shared by the file exchange and the dot transport. It
// keeps the unchanged message prefix, repeats the headers only when they change
// and numbers the turns. Nothing advances until the caller commits a turn.
import { hash } from '../../worker/protocol.ts'
import type { BridgePacket } from '../pi-bridge.ts'

export type TurnFixed = {
  requestedProfile: string
  requestedModel?: string
  requestedPolicy?: { reasoning: string, persistence: string, delegation: string }
}

export function turnAssembler(fixed: TurnFixed) {
  let step = 0, base: string | undefined
  let previous: string[] = [], header = ''
  return {
    build({ id, instructions, tools, messages }: BridgePacket) {
      const digests = messages.map(message => hash(JSON.stringify(message)))
      let keep = 0
      while (keep < previous.length && previous[keep] === digests[keep]) keep++
      const meta = hash(JSON.stringify([instructions, tools]))
      const at = step
      return {
        step: at, id, base, keep,
        messages: structuredClone(messages.slice(keep)) as unknown[],
        // Field order matches the published file turns.
        fields(messages: unknown[], extra: object = {}) {
          return { step: at, id, base, keep, requestedProfile: fixed.requestedProfile,
            ...(fixed.requestedModel && { requestedModel: fixed.requestedModel }),
            ...(fixed.requestedPolicy && at === 0 ? { requestedPolicy: fixed.requestedPolicy } : {}),
            ...(meta === header ? {} : { instructions, tools }), messages, ...extra }
        },
        commit() {
          if (step !== at) throw new Error('Turn already committed')
          header = meta
          previous = digests
          base = id
          step++
        },
      }
    },
    // A closing marker takes the next step number without a packet ID.
    close() { return { step: step++, base } },
  }
}

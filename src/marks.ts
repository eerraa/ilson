import { readdirSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { hash } from './worker/protocol.ts'

const pipes = '//./pipe/'

export function markPrefix(dir: string) {
  return 'ilson-' + hash(realpathSync.native(dir).toLowerCase()).slice(0, 16) + '-'
}

// Outside the router/worker namespace so a supervisor can span successive boots.
export function supervisorName(dir: string) {
  return 'supervisor-' + markPrefix(dir)
}

// One web manager for each home. It outlives the server, so it counts neither as a router nor as a supervisor.
export const managerName = (dir: string) => 'manager-' + markPrefix(dir)
export const hasManager = (dir: string) => readdirSync(pipes).includes(managerName(dir))

export function hasRouter(dir: string, boot: string) {
  return readdirSync(pipes).includes(markPrefix(dir) + 'router-' + boot)
}

export function running(dir: string, includePending = true) {
  const prefix = markPrefix(dir)
  const supervisor = supervisorName(dir)
  return readdirSync(pipes).some(s => s === supervisor || (includePending && s === 'starting-' + supervisor) || s.startsWith(prefix))
}

export function mark(name: string) {
  const server = createServer(socket => socket.destroy())
  return new Promise<typeof server>((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipes + name, () => resolve(server))
  })
}

export async function claim(prefix: string, boot: string) {
  const name = prefix + 'router-' + boot
  const occupied = (except?: string) =>
    readdirSync(pipes).some(s => s.toLowerCase().startsWith(prefix) && s !== except)
  const until = performance.now() + 5000
  do {
    if (!occupied()) {
      const server = await mark(name)
      // Simultaneous starts may both have seen an empty namespace before binding.
      try {
        if (!occupied(name)) return server
      } catch (error) {
        server.close()
        throw error
      }
      server.close()
    }
    await delay(50)
  } while (performance.now() < until)
  throw new Error('Another router or worker still owns this ilson home after 5 seconds')
}

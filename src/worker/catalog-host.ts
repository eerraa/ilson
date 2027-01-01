import { createInterface } from 'node:readline'
import { response } from './catalog-bridge.ts'
import { endServer, type ServerSlot } from './mcp-runtime.ts'

// The worker owns this pipe. Each line is one already admitted command.
// Never accept a new manifest, server address or executable over the pipe.
const fixed = process.argv.slice(2)
if (fixed.length !== 2) process.exit(1)
const slot: ServerSlot = {}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  const [job, request, ms] = JSON.parse(line)
  // Independent backstop if the worker is temporarily unable to service timers.
  const watchdog = setTimeout(() => process.exit(124), ms)
  const { code, json, keep } = await response([...fixed, request], slot)
  clearTimeout(watchdog)
  // A stale reference must not terminate a newer, healthy session.
  process.stdout.write(job + '\t' + (keep ? 2 : code) + '\t' + json + '\n')
  if (code && !keep) break
}
if (slot.current) await endServer(slot.current.client)

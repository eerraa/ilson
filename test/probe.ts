// Four small tools for tests of the front door, which do not need a folder or a worker.
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { ToolProvider } from '../src/router.ts'

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] }
}

export const probe: ToolProvider = server => {
  server.registerTool('probe_echo', {
    description: 'Echo text and count its UTF-8 bytes.',
    inputSchema: z.object({ text: z.string() }),
  }, ({ text: value }) => text(JSON.stringify({ text: value, bytes: Buffer.byteLength(value) })))
  server.registerTool('probe_delay', {
    description: 'Wait for up to five minutes and measure elapsed seconds.',
    inputSchema: z.object({ seconds: z.number().min(0).max(300) }),
  }, async ({ seconds }) => {
    const start = performance.now()
    await delay(seconds * 1000)
    return text(JSON.stringify({ seconds: (performance.now() - start) / 1000 }))
  })
  server.registerTool('probe_size', {
    description: 'Return the requested number of ASCII bytes.',
    inputSchema: z.object({ bytes: z.int().min(0).max(8 * 1024 * 1024) }),
  }, ({ bytes }) => text('x'.repeat(bytes)))
  server.registerTool('probe_info', {
    description: 'Get server time and the request ID.',
    inputSchema: z.object({}),
  }, (_, ctx) => text(JSON.stringify({ time: new Date(), id: ctx.http?.authInfo?.extra?.id })))
}

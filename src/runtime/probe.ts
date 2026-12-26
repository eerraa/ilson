// This diagnostic log is for a supervised trial and is deleted after the trial.
import { appendFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { redact } from '../worker/protocol.ts'
import { engineLog } from '../log.ts'
import type { ToolProvider } from './router.ts'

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
    description: 'Get server time and the request ID in the probe log.',
    inputSchema: z.object({}),
  }, (_, ctx) => text(JSON.stringify({ time: new Date(), id: ctx.http?.authInfo?.extra?.id })))
}

const registrationFields = new Set(['redirect_uris', 'client_name', 'token_endpoint_auth_method',
  'grant_types', 'response_types', 'scope'])

export function registrationDetails(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  return {
    ...Object.fromEntries(Object.entries(body).filter(([name]) => registrationFields.has(name))),
    otherFields: Object.keys(body).filter(name => !registrationFields.has(name)),
  }
}

export function logRequest(dir: string, req: IncomingMessage, res: ServerResponse, path: string,
                           known: boolean, id: string) {
  const start = performance.now()
  const headers = known ? Object.entries(req.headersDistinct).filter(([name]) => name !== 'referer').map(([name, values]) => {
    return [name, values?.map(value => {
      const safe = (name === 'content-length' && /^\d+$/.test(value)) ||
        (name === 'mcp-protocol-version' && /^\d{4}-\d\d-\d\d$/.test(value)) ||
        (name === 'content-type' && /^(application\/json|application\/x-www-form-urlencoded)(; *charset=utf-8)?$/i.test(value)) ||
        (name === 'accept' && value.split(',').every(v => ['*/*', 'application/json', 'text/event-stream'].includes(v.trim())))
      return safe ? value : { length: value.length }
    })]
  }) : []
  const entry = known ? {
    time: new Date(), method: req.method, path, id, headers: Object.fromEntries(headers),
    bodyBytes: Number(req.headers['content-length'] ?? 0),
  } : { path, headers: Object.keys(req.headers).filter(name => name !== 'referer') }
  res.once('close', () => {
    if (known) Object.assign(entry, {
      status: res.writableFinished ? res.statusCode : 499, durationMs: Math.round(performance.now() - start),
    })
    try {
      const bearer = req.headers.authorization?.match(/^Bearer +(.+)$/i)?.[1]
      const clip = (s: string) => redact(bearer && bearer.length >= 20 ? s.replaceAll(bearer, '[redacted]') : s).slice(0, 200)
      const line = JSON.stringify(entry, (_, value) => {
        if (typeof value === 'string') return value === id ? id : clip(value)
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value
        return Object.fromEntries(Object.entries(value).map(([name, item]) => [clip(name), item]))
      })
      appendFileSync(join(dir, 'probe-log.jsonl'), line + '\n')
    } catch {
      engineLog('Could not write probe log')
    }
  })
  return entry
}

export function rpcDetails(body: unknown) {
  if (!body || typeof body !== 'object' || !('method' in body) || typeof body.method !== 'string') return
  const params = 'params' in body && body.params && typeof body.params === 'object'
    ? body.params as Record<string, unknown> : {}
  const args = params.arguments
  const argumentBytes = args && typeof args === 'object'
    ? Object.fromEntries(Object.entries(args).map(([key, value]) =>
        [key, Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value))]))
    : undefined
  const info = body.method === 'initialize' && params.clientInfo && typeof params.clientInfo === 'object'
    ? params.clientInfo as Record<string, unknown> : undefined
  const meta = params._meta
  return {
    method: body.method, tool: typeof params.name === 'string' ? params.name : undefined, argumentBytes,
    metaKeys: meta && typeof meta === 'object' ? Object.keys(meta) : undefined,
    clientInfo: info && { name: typeof info.name === 'string' ? info.name : undefined,
      version: typeof info.version === 'string' ? info.version : undefined },
  }
}

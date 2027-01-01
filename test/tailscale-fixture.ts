import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tailscale } from '../src/tailscale.ts'

type Json = Record<string, any>
export const address = 'https://pc.example.ts.net'
const status = (change: Json = {}, self: Json = {}): Json => ({ Version:'1.106.6-t30c547a20', BackendState:'Running', Unknown:[{ later:1 }],
  Self:{ DNSName:'pc.example.ts.net.', KeyExpiry:'2099-01-01T00:00:00Z', CapMap:{ https:null, funnel:null, other:['x'] }, ...self },
  CurrentTailnet:{ MagicDNSEnabled:true }, ...change })
// One web entry, as `serve` (private) or `funnel` writes it.
export const entry = (port: number, to: string, open: boolean, path = '/', host = 'pc.example.ts.net') => ({
  TCP:{ [port]:{ HTTPS:true } }, Web:{ [host + ':' + port]:{ Handlers:{ [path]:{ Proxy:to } } } }, ...(open && { AllowFunnel:{ [host + ':' + port]:true } }) })

export function fakeTailscale(folder: string, limits = { read:5000, write:5000 }) {
  const file = join(folder, 'tailscale.json')
  let installed = true
  const set = (state: Json) => writeFileSync(file, JSON.stringify({ status:status(), serve:{}, ...state }))
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as Json
  const log = () => existsSync(file + '.log') ? readFileSync(file + '.log', 'utf8').trim().split('\n') : []
  set({})
  return {
    status, set, read, log,
    install(value: boolean) { installed = value },
    writes: () => log().filter(line => !line.endsWith('status --json')),
    // To be called at the end of every test: nothing but the known commands ran.
    check: () => assert.ok(!log().includes('FORBIDDEN'), log().join('\n')),
    funnel: tailscale(async () => installed ? [process.execPath, resolve(import.meta.dirname, 'fake-tailscale.mjs'), file] : undefined, limits),
  }
}

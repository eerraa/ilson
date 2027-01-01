// Only an operator-authored and digest-pinned source chooses the transport.
// No HTTP connection or credential lookup takes place during catalog search.
import tls from 'node:tls'
import { readFileSync, lstatSync } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { blocked, CallError } from './call-error.ts'

export function endpoint(value: string) {
  const u = new URL(value)
  if (u.username || u.password || u.href !== value || /[?#]/.test(value) ||
      !(u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(u.hostname))))
    throw new Error('Expected HTTPS or loopback HTTP without credentials, query or fragment')
  return u
}

export const apiKeyName = /^(?:ILSON_MCP_[A-Z0-9_]{1,80}|EXA_API_KEY(?:_2)?)$/
export const httpSpec = z.union([
  z.strictObject({ appSandbox: z.literal(true) }),
  z.strictObject({
    url: z.string().max(2048).refine(v => { try { endpoint(v); return true } catch { return false } }),
    auth: z.union([
      z.strictObject({ oauth: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/) }),
      z.strictObject({ apiKeyEnv: z.string().regex(apiKeyName) }),
    ]).optional(),
  }).refine(v => !v.auth || !('apiKeyEnv' in v.auth) || v.auth.apiKeyEnv.startsWith('ILSON_MCP_') ||
    v.url === 'https://mcp.exa.ai/mcp'),
])
export type HttpConfig = z.infer<typeof httpSpec>

// The named-program launcher clears inherited variables. Resolve only the
// explicitly selected Windows configuration at connection time. No value in argv.
type Operation = 'protect' | 'unprotect' | 'environment'
function windowsCommand(operation: Operation) {
  const program = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const code = operation === 'environment' ?
    "$n=[Console]::In.ReadToEnd(); $v=[Environment]::GetEnvironmentVariable($n,'User'); if(!$v){$v=[Environment]::GetEnvironmentVariable($n,'Machine')}; [Console]::Write($v)" :
    "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "$r=[Security.Cryptography.ProtectedData]::" + (operation === 'protect' ? 'Protect' : 'Unprotect') +
    "($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write([Convert]::ToBase64String($r))"
  return { program, args: ['-NoProfile','-NoLogo','-NonInteractive','-Command',"$ErrorActionPreference='Stop';"+code],
    options: { encoding: 'utf8' as const, windowsHide: true, timeout: 8000,
      env: { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive,
        TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: join(process.env.SystemRoot!, 'System32'),
        DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false' } } }
}
export function windowsOperation(operation: Operation, data: string) {
  const { program, args, options } = windowsCommand(operation)
  try { return execFileSync(program, args, { ...options, input: data, stdio: ['pipe','pipe','ignore'] }) }
  catch { throw new Error('Local credential unavailable') }
}

// One short secret as text, encrypted by Windows for this user. Reading it back does not hold up the server.
export const protect = (secret: string) => windowsOperation('protect', Buffer.from(secret).toString('base64'))
export async function unprotect(data: string) {
  const { program, args, options } = windowsCommand('unprotect')
  const running = promisify(execFile)(program, args, options)
  running.child.stdin!.on('error', () => {}).end(data)
  return Buffer.from((await running).stdout, 'base64').toString()
}

export function sandboxConnection(data: unknown) {
  const { mcpEndpoint, token } = z.object({
    mcpEndpoint: z.string(), token: z.string().regex(/^[!-~]{1,4096}$/),
  }).parse(data)
  const url = endpoint(mcpEndpoint)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/mcp')
    throw new Error('AppSandbox must use its local listener')
  return { url, headers: { Authorization: 'Bearer ' + token } }
}

async function connection(spec: HttpConfig, signal: AbortSignal): Promise<{ url: URL, headers: Record<string,string> }> {
  if ('appSandbox' in spec) {
    const file = join(process.env.SystemDrive!, 'ProgramData/AppSandbox/host.json')
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 65536) throw new Error('AppSandbox discovery unavailable')
    return sandboxConnection(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))
  }
  const url = endpoint(spec.url)
  if (!spec.auth) return { url, headers: {} }
  if ('apiKeyEnv' in spec.auth) {
    const key = windowsOperation('environment', spec.auth.apiKeyEnv)
    if (!/^[!-~]{1,4096}$/.test(key)) throw new CallError('The API key of this MCP server is missing on the PC', 'sign_in')
    return { url, headers: { 'x-api-key': key } }
  }
  const { accessToken } = await import('./mcp-oauth.ts')
  const token = await accessToken(url, spec.auth.oauth, signal).catch(error => {
    throw blocked(error) ?? new CallError('The sign-in of this MCP server is missing or no longer valid. The owner can sign in again in Ilson', 'sign_in')
  })
  return { url, headers: { Authorization: 'Bearer ' + token } }
}

// Windows holds certificates that Node does not know, such as the one with which a company reads HTTPS.
export const trustSystem = () => tls.setDefaultCACertificates?.([...tls.getCACertificates(), ...tls.getCACertificates('system')])

export async function httpTransport(config: HttpConfig, signal: AbortSignal) {
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
  const { url, headers } = await connection(httpSpec.parse(config), signal)
  signal.throwIfAborted()
  if (url.protocol === 'https:') trustSystem()
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers }, onInsufficientScope: 'throw',
    fetch: async (input, init) => {
      if (new URL(String(input)).href !== url.href) throw new Error('Unexpected MCP endpoint')
      return fetch(input, { ...init, redirect: 'error' })
    },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  })
}

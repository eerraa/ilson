// Interactive login belongs to the local operator. A worker can only use a
// completed, endpoint-bound login. It cannot start consent or retry an MCP call.
import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { homePath, nodeCommand } from '../home.ts'
import { join } from 'node:path'
import { auth, refreshAuthorization } from '@modelcontextprotocol/client'
import type { OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens, FetchLike } from '@modelcontextprotocol/client'
import { hash } from './protocol.ts'
import { endpoint, windowsOperation, httpSpec, trustSystem } from './mcp-http.ts'
import { blocked } from './call-error.ts'

type Login = {
  url: string, account: string, client: StoredOAuthClientInformation, discovery: OAuthDiscoveryState,
  tokens: StoredOAuthTokens, expires?: number, resource?: string,
}
function deadline(tokens: StoredOAuthTokens) {
  return tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000
}
function location(url: URL, account: string, root = join(homePath(), 'oauth')) {
  httpSpec.parse({ url: url.href, auth: { oauth: account } })
  const dir = lstatSync(root, { throwIfNoEntry:false })
  if (dir && !dir.isDirectory()) throw new Error('Invalid login directory')
  return { root, file: join(root, hash(JSON.stringify([url.href, account])) + '.dpapi') }
}
function revision(file: string) {
  const stat = lstatSync(file, { bigint:true, throwIfNoEntry:false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Invalid login file')
  return [stat.dev, stat.ino, stat.ctimeNs].join(':')
}

export function loginSaved(url: URL, account: string, root?: string) {
  return revision(location(url, account, root).file) !== undefined
}

// Login, logout and token refresh share the same short write lock. A slow
// browser callback must not overwrite a newer sign-in or undo a logout.
function commit(file: string, expected: string | undefined, change: () => void) {
  const lock = file + '.refresh'
  mkdirSync(lock)
  try {
    if (revision(file) !== expected) throw new Error('Login changed')
    change()
  } finally { rmdirSync(lock) }
}
export function logout(url: URL, account: string, root?: string) {
  const { file } = location(url, account, root)
  const current = revision(file)
  if (current !== undefined) commit(file, current, () => rmSync(file))
}

function save(file: string, login: Login) {
  const encrypted = windowsOperation('protect', Buffer.from(JSON.stringify(login)).toString('base64'))
  if (!encrypted) throw new Error('Cannot save login')
  const stage = file + '.' + randomUUID()
  try {
    writeFileSync(stage, encrypted, { flag: 'wx', mode: 0o600 })
    renameSync(stage, file)
  } finally { rmSync(stage, { force: true }) }
}
function load(file: string, url: URL, account: string): Login {
  const raw = windowsOperation('unprotect', readFileSync(file, 'ascii'))
  const state: Login = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
  if (state.url !== url.href || state.account !== account) throw new Error('Login mismatch')
  return state
}
function safeUrl(input: URL, server: URL) {
  // Only the configured loopback server may use HTTP. Check the scheme
  // explicitly before handing an authorization URL to Windows.
  const local = input.protocol === 'http:' && input.origin === server.origin
  if (input.username || input.password || !(input.protocol === 'https:' || local))
    throw new Error('OAuth requires a secure endpoint')
}
function oauthFetch(server: URL, signal: AbortSignal): FetchLike {
  trustSystem()
  return async (input, init) => {
    safeUrl(new URL(String(input)), server)
    return fetch(input, { ...init, signal, redirect: 'error' })
  }
}
export async function accessToken(url: URL, account: string, signal: AbortSignal, root?: string) {
  const { file } = location(url, account, root)
  let login = load(file, url, account)
  const fresh = () => login.expires === undefined || login.expires > Date.now() + 30_000
  if (fresh()) return login.tokens.access_token
  const lock = file + '.refresh'
  mkdirSync(lock)
  try {
    login = load(file, url, account)
    if (fresh()) return login.tokens.access_token
    if (!login.tokens.refresh_token) throw new Error('Login expired')
    const tokens = await refreshAuthorization(login.discovery.authorizationServerUrl, {
      clientInformation: login.client, metadata: login.discovery.authorizationServerMetadata,
      resource: login.resource ? new URL(login.resource) : undefined,
      refreshToken: login.tokens.refresh_token, fetchFn: oauthFetch(url, signal),
    })
    save(file, { ...login, tokens, expires: deadline(tokens) })
    return tokens.access_token
  } finally { rmdirSync(lock) }
}

export async function login(url: URL, account: string, show: (url: URL) => void, signal: AbortSignal, root?: string) {
  const where = location(url, account, root)
  const previous = revision(where.file)
  const state = randomBytes(32).toString('hex')
  let verifier = '', client: StoredOAuthClientInformation | undefined, discovery: OAuthDiscoveryState | undefined
  let resource: string | undefined
  const reply = Promise.withResolvers<{ authorizationCode: string, iss?: string }>()
  let redirectUrl = ''
  const listener = createServer((req, res) => {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    const u = URL.parse(req.url ?? '', redirectUrl)
    if (!u || req.method !== 'GET' || req.headers.host !== u.host || u.origin + u.pathname !== redirectUrl ||
        u.searchParams.get('state') !== state || u.searchParams.getAll('state').length !== 1) {
      res.writeHead(400).end('Invalid login response')
      return
    }
    const code = u.searchParams.get('code')
    if (!code || u.searchParams.has('error') || u.searchParams.getAll('code').length !== 1) {
      res.writeHead(400).end('Login declined')
      reply.reject(new Error('Login declined'))
      return
    }
    res.end('Return to Ilson to check login status.')
    reply.resolve({ authorizationCode: code, iss: u.searchParams.get('iss') ?? undefined })
  })
  const cancel = () => reply.reject(new Error('Login cancelled'))
  reply.promise.catch(() => {})
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort',cancel,{ once: true })
    listener.listen(0,'127.0.0.1')
    await once(listener,'listening', { signal })
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('Cannot start callback')
    redirectUrl = 'http://127.0.0.1:' + address.port + '/callback'
    const provider: OAuthClientProvider = {
      redirectUrl, sdkLogger: {}, state: () => state,
      clientMetadata: { client_name: 'Ilson', redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code','refresh_token'], response_types: ['code'] },
      clientInformation: () => client, saveClientInformation: v => { client = v },
      discoveryState: () => discovery, saveDiscoveryState: v => { discovery = v },
      saveResourceUrl: v => { resource = v },
      tokens: () => undefined,
      saveTokens: tokens => {
        if (!client || !discovery) throw new Error('Incomplete login')
        signal.throwIfAborted()
        const record = { url: url.href, account, client, discovery, resource, tokens, expires: deadline(tokens) }
        mkdirSync(where.root, { recursive: true, mode: 0o700 })
        commit(where.file, previous, () => save(where.file, record))
      },
      redirectToAuthorization: link => {
        safeUrl(link, url)
        if (link.searchParams.get('state') !== state || link.searchParams.get('code_challenge_method') !== 'S256')
          throw new Error('Missing OAuth state or PKCE')
        signal.throwIfAborted()
        show(link)
      },
      saveCodeVerifier: value => { verifier = value }, codeVerifier: () => verifier,
    }
    const options = { serverUrl: url, fetchFn: oauthFetch(url, signal) }
    if (await auth(provider, options) !== 'REDIRECT' ||
        await auth(provider, { ...options, ...await reply.promise }) !== 'AUTHORIZED') throw new Error('Login incomplete')
  } finally {
    signal.removeEventListener('abort',cancel)
    listener.close()
    listener.closeAllConnections()
  }
}

if (import.meta.main) {
  try {
    const [command, address, account] = process.argv.slice(2)
    if (!address || !account) throw new Error()
    const url = endpoint(address)
    if (command === 'login' || command === 'reauthenticate') {
      await login(url, account, link => console.log('Open this link locally to sign in:\n' + link.href), AbortSignal.timeout(300000))
      console.log('Ilson login saved.')
    } else if (command === 'logout') {
      logout(url, account)
      console.log('Saved login removed locally.')
    } else if (command === 'status') {
      console.log(JSON.stringify({ saved:loginSaved(url, account) }))
    } else throw new Error()
  } catch (error) {
    console.error(blocked(error)?.message ??
      `OAuth failed. Usage: ${nodeCommand()} src/worker/mcp-oauth.ts login|reauthenticate|status|logout <url> <account>`)
    process.exitCode = 1
  }
}

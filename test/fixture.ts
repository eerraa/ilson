import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { cli } from '../src/cli.ts'
import { startRouter } from '../src/router.ts'
import type { ToolProvider } from '../src/router.ts'
import { hash, random, requestId } from '../src/state.ts'
import { mcpCall } from './mcp-call.ts'
import { probe } from './probe.ts'

export const callback = 'https://example.com/callback'
export const verifier = random()
export const resource = '/.well-known/oauth-protected-resource'
export const registration = { client_name: 'Example', redirect_uris: [callback] }

export async function setup(t: TestContext, local = true, provider?: ToolProvider, engine?: object, shareLocalPorts = false,
                            clock?: () => number, publicUrl = 'https://example.com') {
  const previous = process.env.ILSON_HOME
  const root = mkdtempSync(join(tmpdir(), 'ilson-front-'))
  const home = join(root, 'home')
  const installation = join(root, 'install', 'engine')
  mkdirSync(join(installation, 'src'), { recursive: true })
  process.env.ILSON_HOME = home
  let running: Awaited<ReturnType<typeof startRouter>> | undefined
  t.after(async () => {
    if (running?.http.listening) {
      running.http.close()
      running.http.closeAllConnections()
      await running.closed
    }
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    assert.equal(root.startsWith(join(tmpdir(), 'ilson-front-')), true)
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  let time = Date.now()
  // Multi-process tests may use the same wall clock as the standalone CLI.
  const now = clock ?? (() => time)
  const run = (...args: string[]) => cli(args, now, installation, root)
  const list = async (...args: string[]) => JSON.parse(await run(...args, '--json'))
  const defaults = await list('config', 'show')
  assert.deepEqual(defaults.protectedFolders, [])
  assert.equal(defaults.port, 24026)
  assert.equal(defaults.redirectHosts.length, 2)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ redirectHosts: ['example.com'], ...engine }))
  await assert.rejects(startRouter({ port: 0 }), /public-url/)
  if (!local) await run('config', 'set', 'public-url', publicUrl)
  running = await startRouter({ port: 0, local, shareLocalPorts, provider: provider ?? (engine ? undefined : probe), now })
  const { url } = running
  const get = (path: string, headers: Record<string, string> = {}) => fetch(url + path, { redirect: 'manual', headers })
  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    fetch(url + path, { method: 'POST', body, headers })
  // Enrollment is closed unless the owner opens it; the helpers open it as the owner would.
  const register = async (extra = {}) => {
    await run('enroll')
    return post('/register', JSON.stringify({ ...registration, ...extra }), { 'Content-Type': 'application/json' })
  }
  const form = (params: Record<string, string>, headers = {}) => post('/token', new URLSearchParams(params).toString(),
    { 'Content-Type': 'application/x-www-form-urlencoded', ...headers })
  // A text goes out as it is; a call of mcpCall brings the headers that belong to it.
  const mcp = (access = '', call: string | ReturnType<typeof mcpCall> = '{}', extra = {}) => post('/mcp', typeof call === 'string' ? call : call.body, {
    ...(access && { Authorization: 'Bearer ' + access }), 'Content-Type': 'application/json', ...(typeof call !== 'string' && call.headers), ...extra,
  })
  async function checkTools(access: string) {
    const response = await mcp(access, mcpCall('tools/list'))
    assert.equal(response.status, 200)
    const data = await response.json() as { result: { tools: { name: string }[] } }
    assert.deepEqual(data.result.tools.map(tool => tool.name).sort(), ['probe_delay', 'probe_echo', 'probe_info', 'probe_size'])
  }
  const jar = new Map([['other', '1']])
  const begin = (client_id: string, extra = {}) => fetch(url + '/authorize?' + new URLSearchParams({
    client_id, response_type: 'code', state: 'one & two', redirect_uri: callback,
    code_challenge: hash(verifier), code_challenge_method: 'S256', ...extra,
  }), { redirect: 'manual', headers: { 'CF-Connecting-IP': '192.0.2.1' } })
  async function attempt(client: string) {
    const page = await begin(client)
    assert.equal(page.status, 200)
    const html = await page.text()
    const number = html.match(/id="number">(\d{3} \d{3})</)?.[1]
    const match = page.headers.get('set-cookie')?.match(/^ilson_attempt_([\w-]+)=([\w-]{43}); Path=\/authorize; Max-Age=600; HttpOnly; SameSite=Strict/)
    assert.ok(number && match)
    const pageId = match[1]!, secret = match[2]!
    assert.ok(!html.includes(secret))
    const query = '?page=' + pageId
    assert.ok(html.includes('/authorize/status' + query) && html.includes('/authorize/complete' + query))
    jar.set('ilson_attempt_' + pageId, secret)
    const cookie = () => ({ Cookie: Array.from(jar, ([k, v]) => k + '=' + v).join('; ') })
    return {
      number, request: requestId(hash(secret)), secret, pageId,
      status: async () => (await (await get('/authorize/status' + query, cookie())).json() as { status: string }).status,
      complete: () => get('/authorize/complete' + query, cookie()),
    }
  }
  let grants = 0
  async function grant(method = 'none', ...rights: string[]) {
    const response = await register({ token_endpoint_auth_method: method })
    assert.equal(response.status, 201)
    const { client_id, client_secret } = await response.json() as { client_id: string, client_secret?: string }
    const page = await attempt(client_id)
    assert.equal(await page.status(), 'pending')
    assert.deepEqual(await list('approvals'),
      [{ request: page.request, number: page.number, redirect: callback, claimedName: 'Example', remote: '192.0.2.1', ageSeconds: 0 }])
    await run('approve', page.request, '--label', 'example' + (grants++ || ''), ...rights)
    assert.equal(await page.status(), 'approved')
    const response2 = await page.complete()
    assert.equal(response2.status, 302)
    const redirect = new URL(response2.headers.get('location')!)
    assert.equal(redirect.origin + redirect.pathname, callback)
    assert.equal(redirect.searchParams.get('iss'), url)
    assert.equal(redirect.searchParams.get('state'), 'one & two')
    const code = redirect.searchParams.get('code')!
    assert.match(code, /^[\w-]{43}$/)
    assert.equal((await page.complete()).status, 400)
    const params = { client_id, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier }
    return { params, page, client_secret }
  }
  async function issue(...rights: string[]) {
    const grantInfo = await grant('none', ...rights)
    const response = await form(grantInfo.params)
    assert.equal(response.status, 200)
    const tokens = await response.json() as { access_token: string, refresh_token: string }
    return { ...tokens, ...grantInfo }
  }
  return { ...running, installation, checkTools, get, post, register, form, begin, attempt, grant, issue, mcp, run, list, home, root, url,
    advance: (ms: number) => { time += ms } }
}


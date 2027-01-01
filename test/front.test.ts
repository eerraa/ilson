import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startRouter } from '../src/router.ts'
import { hash, openDatabase, random } from '../src/state.ts'
import { callback, registration, resource, setup, verifier } from './fixture.ts'
import { mcpCall } from './mcp-call.ts'

test('discovery, local approval, SDK client, probes and private log fields', async t => {
  const f = await setup(t)
  for (const path of [resource, resource + '/mcp']) {
    const meta = await (await f.get(path)).json() as { resource: string, authorization_servers: string[] }
    assert.equal(meta.resource, f.url + '/mcp')
    assert.deepEqual(meta.authorization_servers, [f.url])
  }
  const meta = await (await f.get('/.well-known/oauth-authorization-server')).json() as { issuer: string, code_challenge_methods_supported: string[] }
  assert.equal(meta.issuer, f.url)
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256'])
  const { access_token, refresh_token, params, page } = await f.issue()
  const client = new Client({ name: 'example', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
  const transport = new StreamableHTTPClientTransport(new URL(f.url + '/mcp'), {
    requestInit: { headers: { authorization: 'Bearer ' + access_token, 'x-secret-test': 'hidden-value',
      cookie: 'private-cookie', 'x-test-token': 'private-value', 'x-example': 'public-value' } },
  })
  try {
    await client.connect(transport)
    const call = async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args, _meta: { example: 'marker' } })
      const first = result.content[0]
      assert.ok(first?.type === 'text' && !result.isError, JSON.stringify(first))
      return first.text
    }
    assert.deepEqual(JSON.parse(await call('probe_echo', { text: 'é' })), { text: 'é', bytes: 2 })
    assert.equal((await call('probe_size', { bytes: 1024 })).length, 1024)
    assert.ok(JSON.parse(await call('probe_delay', { seconds: 0 })).seconds >= 0)
    const info = JSON.parse(await call('probe_info'))
    assert.ok(info.id && info.time)
    // Nothing a client sends is written down, and of what signs it in only a digest.
    for (const secret of [access_token, refresh_token, params.code, page.secret, page.number, 'marker', 'public-value', 'private-cookie', 'private-value']) {
      for (const file of readdirSync(f.home).filter(name => /^state\.db|\.jsonl$/.test(name))) {
        assert.ok(!readFileSync(join(f.home, file)).includes(secret), file)
      }
    }
  } finally { await client.close() }
})

test('authorization codes enforce PKCE, client, redirect, expiry and single use', async t => {
  const f = await setup(t)
  const { params } = await f.grant()
  const other = await (await f.register()).json() as { client_id: string }
  for (const change of [{ code_verifier: random() }, { client_id: other.client_id }, { redirect_uri: callback + '2' }]) {
    assert.equal((await f.form({ ...params, ...change })).status, 400)
  }
  assert.equal((await f.form(params)).status, 200)
  assert.equal((await f.form(params)).status, 400)
  const later = await f.grant()
  f.advance(60_000)
  assert.equal((await f.form(later.params)).status, 400)
})

test('rotation, retry without extending grace, one-hour access and thirty days of inactivity', async t => {
  const f = await setup(t)
  const { access_token, refresh_token, params } = await f.issue()
  const refresh = (value: string) => f.form({
    grant_type: 'refresh_token', client_id: params.client_id, refresh_token: value,
  })
  const first = await (await refresh(refresh_token)).json() as { refresh_token: string }
  assert.ok(first.refresh_token && first.refresh_token !== refresh_token)
  f.advance(59_999)
  const retry = await refresh(refresh_token)
  assert.equal(retry.status, 200)
  const current = (await retry.json() as { refresh_token: string }).refresh_token
  assert.notEqual(first.refresh_token, current)
  assert.equal((await refresh(first.refresh_token)).status, 400)
  f.advance(1)
  assert.equal((await refresh(refresh_token)).status, 400)
  f.advance(3540_000)
  assert.equal((await f.mcp(access_token)).status, 401)
  f.advance(30 * 86400_000 - 3600_000)
  const last = await refresh(current)
  assert.equal(last.status, 200)
  f.advance(30 * 86400_000)
  assert.equal((await refresh((await last.json() as { refresh_token: string }).refresh_token)).status, 400)
})

for (const method of ['client_secret_post', 'client_secret_basic']) {
  test(method + ' requires the issued secret and the registered method', async t => {
    const f = await setup(t)
    const { params, client_secret } = await f.grant(method)
    assert.ok(client_secret)
    assert.equal((await f.form(params)).status, 401)
    const exchange = (secret: string) => method === 'client_secret_post'
      ? f.form({ ...params, client_secret: secret })
      : f.form(params, { Authorization: 'Basic ' + Buffer.from(params.client_id + ':' + secret).toString('base64') })
    assert.equal((await exchange(random())).status, 401)
    assert.equal((await exchange(client_secret)).status, 200)
    for (const file of readdirSync(f.home)) assert.ok(!readFileSync(join(f.home, file)).includes(client_secret))
  })
}

test('untrusted redirects and missing or weak PKCE are rejected before approval', async t => {
  const f = await setup(t)
  for (const uri of ['https://sub.example.com/a', 'http://example.com', callback + '#frag', 'https://example.com:8123']) {
    assert.equal((await f.register({ redirect_uris: [callback, uri] })).status, 400)
  }
  const client = await (await f.register()).json() as { client_id: string }
  for (const change of [{ redirect_uri: callback + '2' }, { code_challenge_method: 'plain' },
    { code_challenge: '' }, { response_type: 'token' }, { resource: 'https://example.com' }]) {
    assert.equal((await f.begin(client.client_id, change)).status, 400)
  }
  assert.deepEqual(await f.list('approvals'), [])
})

test('denied and expired attempts never redirect and cannot be approved', async t => {
  const f = await setup(t)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  const denied = await f.attempt(client_id)
  await f.run('deny', denied.request)
  assert.equal(await denied.status(), 'denied')
  assert.equal((await denied.complete()).headers.get('location'), null)
  await assert.rejects(f.run('approve', denied.request, '--label', 'example'), /No open/)
  const stale = await f.attempt(client_id)
  f.advance(600_000)
  assert.equal(await stale.status(), 'expired')
  assert.equal((await stale.complete()).headers.get('location'), null)
  await assert.rejects(f.run('approve', stale.request, '--label', 'example'), /No open/)
  assert.deepEqual(await f.list('connections'), [])
})

test('five open approvals at a time, with capacity returned on expiry', async t => {
  const f = await setup(t)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  for (let i = 0; i < 5; i++) await f.attempt(client_id)
  const busy = await f.begin(client_id)
  assert.equal(busy.status, 429)
  assert.match(await busy.text(), /Too many requests/)
  assert.equal((await f.list('approvals')).length, 5)
  f.advance(600_000)
  await f.run('enroll')
  await f.attempt(client_id)
})

test('challenge, origin, method, size limits, unknown paths and issuer independent of Host', async t => {
  const f = await setup(t, false)
  assert.equal((await (await f.get(resource)).json() as { resource: string }).resource, 'https://example.com/mcp')
  for (const token of ['', random()]) {
    const response = await f.mcp(token)
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('www-authenticate'), 'Bearer resource_metadata="https://example.com' + resource + '"')
  }
  assert.equal((await f.mcp('', '{}', { Origin: 'https://example.com' })).status, 403)
  assert.equal((await f.get('/mcp')).status, 405)
  const unknown = await f.post('/not-found?hidden-query', 'hidden-body', { 'x-example': 'hidden-header' })
  assert.equal(unknown.status, 404)
  assert.equal((await f.post('/register', 'x'.repeat(65537))).status, 403)
  await f.run('enroll')
  for (const path of ['/register', '/token']) assert.equal((await f.post(path, 'x'.repeat(65537))).status, 413)
})

test('stop, resume and revoke affect the live router immediately', async t => {
  const f = await setup(t)
  const { access_token, refresh_token, params } = await f.issue()
  assert.equal((await f.mcp(access_token, 'x'.repeat(1024 * 1024 + 1))).status, 413)
  assert.equal((await f.mcp(access_token, '{}', { Origin: 'null' })).status, 403)
  await f.run('stop')
  assert.equal((await f.list('status')).stopped, true)
  const stopped = await f.mcp(access_token)
  assert.equal(stopped.status, 503)
  assert.match(await stopped.text(), /stopped/i)
  await f.run('resume')
  assert.equal((await f.list('status')).stopped, false)
  await f.checkTools(access_token)
  const [{ id }] = await f.list('connections')
  await f.run('revoke', id)
  assert.equal((await f.mcp(access_token)).status, 401)
  assert.equal((await f.form({ grant_type: 'refresh_token', client_id: params.client_id, refresh_token })).status, 400)
})

test('approval rules, folder containment, named programs and fixed arguments', async t => {
  const f = await setup(t)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  const page = await f.attempt(client_id)
  const approve = (...args: string[]) => f.run('approve', page.request, '--label', 'test', ...args)
  await assert.rejects(approve('--commands', 'all'), /requires --write/)
  mkdirSync(join(f.home, 'inside'))
  for (const path of [join(f.home, 'inside'), f.home, f.root, 'relative', join(f.root, 'missing')]) {
    await assert.rejects(approve('--folder', path))
  }
  const safe = join(f.root, 'work')
  mkdirSync(safe)
  await approve('--folder', safe, '--commands', 'named')
  const [{ id, ceiling }] = await f.list('connections')
  const { dev, ino } = statSync(safe, { bigint: true })
  assert.deepEqual(ceiling, { folders: [{ path: safe, dev: String(dev), ino: String(ino) }], commands: 'named', write: false, programs: [] })
  const set = (...args: string[]) => f.run('program', 'set', id, 'example', '--', ...args)
  const bin = join(f.root, 'bin')
  mkdirSync(bin)
  for (const exe of ['node.exe', 'PYTHON3.EXE', 'pwsh.exe', 'CMD.exe', 'bash']) {
    const file = join(bin, exe)
    writeFileSync(file, '')
    await assert.rejects(set(file), /interpreter/)
  }
  await set(process.execPath, 'example.js', '--fixed')
  assert.deepEqual((await f.list('connections'))[0].ceiling.programs[0].args, ['example.js', '--fixed'])
  await f.run('program', 'remove', id, 'example')
  assert.deepEqual((await f.list('connections'))[0].ceiling.programs, [])
})

test('provider receives current connection and ceiling, and is never invoked while stopped', async t => {
  const calls: string[] = []
  const f = await setup(t, true, (server, connection) => {
    calls.push(connection.id + ':' + connection.label + ':' + connection.ceiling.programs.length)
    server.registerTool('example', {}, () => ({ content: [] }))
  })
  const { access_token } = await f.issue()
  const [{ id }] = await f.list('connections')
  const list = () => f.mcp(access_token, mcpCall('tools/list'))
  const first = await list()
  assert.equal(first.status, 200)
  assert.doesNotMatch(await first.text(), /probe_echo/)
  await f.run('program', 'set', id, 'example', '--', process.execPath, 'example.js')
  assert.equal((await list()).status, 200)
  await f.run('stop')
  assert.equal((await list()).status, 503)
  assert.deepEqual(calls, [id + ':example:0', id + ':example:1'])
})

test('registration limits per address and overall reset after one minute', async t => {
  const f = await setup(t)
  await f.run('enroll')
  for (let i = 0; i < 300; i++) {
    const ip = '192.0.2.' + (1 + Math.floor(i / 30))
    const response = await f.post('/register', '{}', { 'CF-Connecting-IP': ip })
    assert.equal(response.status, 400)
    if (i === 29) assert.equal((await f.post('/register', '{}', { 'CF-Connecting-IP': ip })).status, 429)
  }
  assert.equal((await f.register()).status, 429)
  f.advance(60_000)
  assert.equal((await f.register()).status, 201)
})

// Behind Tailscale Funnel a caller can send any CF-Connecting-IP; only X-Forwarded-For is written by Tailscale.
for (const [address, trusted, invented] of [['https://example.com', 'CF-Connecting-IP', 'X-Forwarded-For'],
  ['https://pc.example.ts.net', 'X-Forwarded-For', 'CF-Connecting-IP']] as const) {
  test('limits count callers of ' + address + ' by ' + trusted + ' alone', async t => {
    const f = await setup(t, false, undefined, undefined, false, undefined, address)
    await f.run('enroll')
    const send = (headers: Record<string, string>) => f.post('/register', '{}', headers).then(r => r.status)
    for (let i = 0; i < 30; i++) assert.equal(await send({ [trusted]: '192.0.2.1', [invented]: '198.51.100.' + i }), 400)
    // An invented address or something that is none does not help the same caller. Another caller is not affected.
    assert.equal(await send({ [trusted]: '192.0.2.1', [invented]: '198.51.100.99' }), 429)
    assert.equal(await send({ [trusted]: '192.0.2.2' }), 400)
    for (let i = 0; i < 30; i++) assert.equal(await send({ [trusted]: 'not-an-address-' + i, [invented]: '198.51.100.' + i }), 400)
    assert.equal(await send({ [trusted]: '192.0.2.3, 192.0.2.4' }), 429)
    assert.equal(await send({}), 429)
  })
}

test('a flood of strangers on /token leaves sign-in and renewal of a connection alone', async t => {
  const f = await setup(t)
  const granted = await f.grant()
  const flood = async (count: number, address: (i: number) => string) => {
    const seen = new Map<number, number>()
    for (let i = 0; i < count; i += 50) for (const status of await Promise.all(Array.from({ length: Math.min(50, count - i) }, (_, k) =>
      f.form({ grant_type: 'refresh_token', client_id: granted.params.client_id, refresh_token: random() }, { 'CF-Connecting-IP': address(i + k) })
        .then(r => r.status)))) seen.set(status, (seen.get(status) ?? 0) + 1)
    return Object.fromEntries(seen)
  }
  // The strangers share ChatGPT's address here, as behind a tunnel that names nobody, and then use up the overall limit too.
  assert.deepEqual(await flood(130, () => '192.0.2.1'), { 400: 120, 429: 10 })
  assert.deepEqual(await flood(1100, i => '198.51.100.' + i % 250), { 400: 1080, 429: 20 })
  // A connection's own code and refresh tokens still work, from the same address.
  const same = { 'CF-Connecting-IP': '192.0.2.1' }
  const first = await f.form(granted.params, same)
  assert.equal(first.status, 200)
  let { access_token, refresh_token } = await first.json() as { access_token: string, refresh_token: string }
  await f.checkTools(access_token)
  const renew = () => f.form({ grant_type: 'refresh_token', client_id: granted.params.client_id, refresh_token }, same)
  for (let i = 0; i < 119; i++) {
    const reply = await renew()
    assert.equal(reply.status, 200)
    refresh_token = (await reply.json() as { refresh_token: string }).refresh_token
  }
  // The connection has a limit of its own, and a used code counts as a stranger's.
  assert.equal((await renew()).status, 429)
  assert.equal((await f.form(granted.params, same)).status, 429)
  f.advance(60_000)
  assert.equal((await renew()).status, 200)
  assert.equal((await f.post('/token', 'x'.repeat(16385))).status, 413)
})

test('unfinished requests to /token take no place from the calls of a connection', async t => {
  const f = await setup(t)
  const { access_token } = await f.issue()
  const open = Array.from({ length: 150 }, () => {
    const req = request(f.url + '/token', { method: 'POST', headers: { 'Content-Length': '100' } })
    req.on('error', () => {})
    req.write('x')
    return req
  })
  try {
    await Promise.all(open.map(req => req.socket?.connecting === false ? undefined : once(req, 'socket').then(([s]) => s.connecting ? once(s, 'connect') : undefined)))
    await f.checkTools(access_token)
  } finally { for (const req of open) req.destroy() }
})

test('registration cap evicts the oldest unconnected client and preserves approved clients', async t => {
  const f = await setup(t)
  const { params } = await f.issue()
  const oldest = (await (await f.register()).json() as { client_id: string }).client_id
  for (let i = 0; i < 255; i++) {
    if (i % 25 === 0) f.advance(60_000)
    const response = await f.register()
    assert.equal(response.status, 201)
    await response.text()
  }
  assert.equal((await f.begin(oldest)).status, 200)
  assert.equal((await f.register()).status, 201)
  assert.equal((await f.begin(oldest)).status, 400)
  assert.equal((await f.begin(params.client_id)).status, 200)
})


test('one protocol is served and the largest response is exactly 8 MiB', async t => {
  const f = await setup(t)
  const { access_token } = await f.issue()
  const request = (method: string, params = {}) => f.mcp(access_token, mcpCall(method, params))
  const hello = await request('server/discover')
  assert.equal(hello.status, 200)
  assert.match(hello.headers.get('content-type')!, /application\/json/)
  const { supportedVersions } = (await hello.json() as { result: Record<string, unknown> }).result
  assert.deepEqual(supportedVersions, ['2026-07-28'])
  // A client of an earlier protocol is told which one is spoken here.
  const old = await f.mcp(access_token, JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'example', version: '1.0' } } }), { Accept: 'application/json, text/event-stream' })
  assert.equal(old.status, 400)
  const { id, error } = await old.json() as { id: number, error: { data: { supported: string[] } } }
  assert.deepEqual([id, error.data.supported], [7, ['2026-07-28']])
  // Nothing here changes while a client listens, and a listener would hold one of the places of the calls.
  assert.ok((await (await request('subscriptions/listen', { notifications: {} })).json() as { error?: object }).error)
  const bytes = 8 * 1024 * 1024
  const response = await request('tools/call', { name: 'probe_size', arguments: { bytes } })
  const result = await response.json() as { result: { content: [{ text: string }] } }
  assert.equal(Buffer.byteLength(result.result.content[0].text), bytes)
})


test('enrollment is closed unless opened, one approval closes it, a label names one live connection, Host is checked', async t => {
  const f = await setup(t)
  const json = { 'Content-Type': 'application/json' }
  assert.equal((await f.post('/register', JSON.stringify(registration), json)).status, 403)
  const first = await f.issue()
  assert.equal((await f.list('status')).enrolling, false)
  assert.equal((await f.post('/register', JSON.stringify(registration), json)).status, 403)
  assert.equal((await f.get('/authorize?client_id=' + first.params.client_id)).status, 403)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  const page = await f.attempt(client_id)
  await assert.rejects(f.run('approve', page.request, '--label', 'example'), /in use/)
  await f.checkTools(first.access_token)
  await f.run('approve', page.request, '--label', 'example', '--replace')
  assert.equal((await f.mcp(first.access_token)).status, 401)
  const connections = await f.list('connections') as { revoked: boolean }[]
  assert.deepEqual(connections.map(c => c.revoked), [true, false])
  await f.run('enroll', '--minutes', '1')
  assert.equal((await f.list('status')).enrolling, true)
  f.advance(60_000)
  assert.equal((await f.list('status')).enrolling, false)
  await f.run('enroll')
  await f.run('enroll', 'close')
  assert.equal((await f.list('status')).enrolling, false)
  await assert.rejects(f.run('enroll', '--minutes', '31'))
  const status = await new Promise<number>((resolve, reject) => {
    request(f.url + '/mcp', { method: 'POST', headers: { Host: 'attacker.example' } }, response => {
      response.resume()
      resolve(response.statusCode!)
    }).on('error', reject).end('{}')
  })
  assert.equal(status, 421)
})

test('protected folders and named programs exclude overlapping ceilings across connections', async t => {
  const f = await setup(t)
  const mail = join(f.root, 'private', 'mail')
  const work = join(f.root, 'work')
  const tools = join(f.root, 'tools')
  for (const path of [mail, work, tools]) mkdirSync(join(path, 'sub'), { recursive: true })
  const alias = join(f.root, 'alias')
  symlinkSync(f.installation, alias, 'junction')
  writeFileSync(join(f.home, 'config.json'), JSON.stringify({ protectedFolders: [mail], redirectHosts: ['example.com'] }))
  const { client_id } = await (await f.register()).json() as { client_id: string }
  const first = await f.attempt(client_id)
  const approve = (request: string, label: string, path: string) =>
    f.run('approve', request, '--label', label, '--folder', path, '--commands', 'named')
  for (const path of [dirname(process.execPath), f.installation, join(f.installation, 'src'), join(f.root, 'install'), alias,
    join(alias, 'src'), join(f.root, 'private'), mail, join(mail, 'sub')]) {
    await assert.rejects(approve(first.request, 'first', path), /protected/)
  }
  await approve(first.request, 'first', work)
  await f.run('enroll')
  const second = await f.attempt(client_id)
  await approve(second.request, 'second', join(tools, 'sub'))
  const [a, b] = await f.list('connections')
  const set = (id: string, path: string) => f.run('program', 'set', id, 'run',
    '--env', 'FIRST=a=b', '--env', 'SECOND=', '--', path, '--env', 'fixed')
  const exe = join(work, 'sub', 'tool.exe')
  await assert.rejects(set(b.id, exe), /ENOENT/)
  await assert.rejects(set(b.id, work), /program file/)
  writeFileSync(exe, '')
  await assert.rejects(set(b.id, exe), /ceiling/)
  const bin = join(tools, 'tool.exe')
  writeFileSync(bin, '')
  await assert.rejects(set(a.id, bin), /ceiling/)
  await f.run('revoke', b.id)
  await set(a.id, bin)
  assert.deepEqual((await f.list('connections'))[0].ceiling.programs,
    [{ name: 'run', path: bin, args: ['--env', 'fixed'], env: { FIRST: 'a=b', SECOND: '' } }])
  await f.run('enroll')
  const third = await f.attempt(client_id)
  await assert.rejects(approve(third.request, 'third', tools), /named program/)
  await assert.rejects(approve(third.request, 'third', join(tools, 'sub')), /named program/)
  await f.run('revoke', a.id)
  await approve(third.request, 'third', tools)
  await set((await f.list('connections'))[2].id, exe)
})

test('two tabs share a cookie jar and only the chosen attempt survives approval', async t => {
  const f = await setup(t)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  const a = await f.attempt(client_id), b = await f.attempt(client_id)
  assert.notEqual(a.pageId, b.pageId)
  assert.equal((await f.list('approvals')).length, 2)
  await f.run('approve', a.request, '--label', 'a')
  assert.equal(await a.status(), 'approved')
  assert.equal(await b.status(), 'denied')
  await assert.rejects(f.run('approve', b.request, '--label', 'b'), /No open/)
  await f.run('enroll')
  await assert.rejects(f.run('approve', b.request, '--label', 'b'), /No open/)
  assert.equal((await b.complete()).status, 400)
  assert.equal((await a.complete()).status, 302)
})

test('manual close, expiry and reopening invalidate pending attempts', async t => {
  const f = await setup(t)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  const reject = (request: string) => assert.rejects(f.run('approve', request, '--label', 'test'), /No open/)
  const closed = await f.attempt(client_id)
  await f.run('enroll', 'close')
  assert.equal(await closed.status(), 'denied')
  await reject(closed.request)
  await f.run('enroll', '--minutes', '1')
  const expired = await f.attempt(client_id)
  f.advance(60_000)
  await reject(expired.request)
  assert.deepEqual(await f.list('approvals'), [])
  await f.run('enroll')
  await reject(expired.request)
  const replaced = await f.attempt(client_id)
  await f.run('enroll')
  assert.equal(await replaced.status(), 'denied')
  await reject(replaced.request)
})

test('closing enrollment during a registration upload refuses the transaction', async t => {
  const f = await setup(t)
  await f.run('enroll')
  const body = JSON.stringify(registration)
  const started = once(f.http, 'request')
  const req = request(f.url + '/register', { method: 'POST', headers: { 'Content-Length': Buffer.byteLength(body) } })
  const response = once(req, 'response')
  req.write(body.slice(0, 1))
  await started
  await f.run('enroll', 'close')
  req.end(body.slice(1))
  const [res] = await response
  res.resume()
  assert.equal(res.statusCode, 403)
})

test('discovery GET ignores its body and batches never reach dispatch', async t => {
  let dispatched = false
  const f = await setup(t, true, () => { dispatched = true })
  const { access_token } = await f.issue()
  let reads = 0
  f.http.prependOnceListener('request', req => {
    const iterator = req.iterator.bind(req)
    t.mock.method(req, 'iterator', () => { reads++; return iterator() })
  })
  const req = request(f.url + resource, { headers: { 'Content-Length': 4 } })
  const response = once(req, 'response')
  req.end('data')
  const [res] = await response
  res.resume()
  assert.equal(res.statusCode, 200)
  assert.equal(reads, 0)
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pc_read', arguments: {} } }
  for (const batch of [[], [rpc], [rpc, { ...rpc, id: 2 }]]) {
    const reply = await f.mcp(access_token, JSON.stringify(batch), { Accept: 'application/json, text/event-stream' })
    assert.equal(reply.status, 400)
    assert.deepEqual(await reply.json(), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one request at a time' } })
  }
  assert.equal(dispatched, false)
})

// Only a connection, which signs in with the address, keeps the home to it.
function connection(home: string) {
  const db = new DatabaseSync(join(home, 'state.db'), { timeout: 5000 })
  try {
    db.exec("INSERT INTO clients (id,name,redirects,method) VALUES ('c','x','[]','none')")
    db.exec("INSERT INTO connections (id,client,label,ceiling) VALUES ('a','c','x','{}')")
  } finally { db.close() }
}

for (const local of [true, false]) {
  test('connections keep the first issuer in ' + (local ? 'local' : 'public') + ' mode', async t => {
    const f = await setup(t, local)
    connection(f.home)
    const file = join(f.home, 'config.json'), other = 'https://other.example'
    if (!local) {
      await f.run('config', 'set', 'public-url', 'https://example.com/')
      await assert.rejects(startRouter({ port: 0, local:true }), /different issuer/)
    }
    const before = readFileSync(file, 'utf8')
    await assert.rejects(f.run('config', 'set', 'public-url', other), /No change was saved/)
    assert.equal(readFileSync(file, 'utf8'), before)
    // Someone can still edit the settings by hand. The router must independently enforce its original pin.
    writeFileSync(file, JSON.stringify({ ...JSON.parse(before), publicUrl:other }))
    await assert.rejects(startRouter({ port: 0 }), /different issuer/)
    if (!local) {
      await f.run('config', 'set', 'public-url', 'https://example.com')
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).publicUrl, 'https://example.com')
    }
  })
}

test('only the presented refresh token and its immediate successor survive rotation', async t => {
  const f = await setup(t)
  const { refresh_token, params } = await f.issue()
  const rotate = (value: string) => f.form({ grant_type: 'refresh_token', client_id: params.client_id, refresh_token: value })
  const next = await (await rotate(refresh_token)).json() as { refresh_token: string }
  assert.equal((await rotate(next.refresh_token)).status, 200)
  assert.equal((await rotate(refresh_token)).status, 400)
  assert.equal((await rotate(next.refresh_token)).status, 200)
})

test('activation and abandoned approvals are swept on listing, timer and approval', async t => {
  const f = await setup(t)
  const { params } = await f.issue()
  const db = new DatabaseSync(join(f.home, 'state.db'))
  try {
    const flags = () => db.prepare('SELECT activated,revoked FROM connections ORDER BY rowid').all()
      .map(row => [row.activated, row.revoked])
    const reserve = async (label: string) => {
      await f.run('enroll')
      const attempt = await f.attempt(params.client_id)
      await f.run('approve', attempt.request, '--label', label)
      return attempt
    }
    await reserve('listing')
    assert.deepEqual((await f.list('connections')).map((c: { activated: boolean }) => c.activated), [true, false])
    f.advance(600_000)
    assert.equal((await f.list('connections'))[1].revoked, true)
    const abandoned = await reserve('request')
    assert.equal((await abandoned.complete()).status, 302)
    f.advance(60_000)
    await f.get(resource)
    await new Promise(resolve => setTimeout(resolve, 1150))
    assert.deepEqual(flags(), [[1, 0], [0, 1], [0, 1]])
    await reserve('reuse')
    await f.run('enroll')
    const replacement = await f.attempt(params.client_id)
    db.exec("DELETE FROM attempts WHERE status='approved'")
    await f.run('approve', replacement.request, '--label', 'reuse')
    assert.deepEqual(flags().slice(-2), [[0, 1], [0, 0]])
  } finally { db.close() }
})

test('new state is version 5 and other nonempty schemas are refused without discarding the home', async t => {
  const f = await setup(t)
  f.http.close()
  await f.closed
  const file = join(f.home, 'state.db')
  const current = new DatabaseSync(file)
  try {
    assert.equal(current.prepare('PRAGMA user_version').get()!.user_version, 5)
  } finally { current.close() }
  const old = join(f.root, 'old')
  mkdirSync(old)
  process.env.ILSON_HOME = old
  const path = join(old, 'state.db')
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE previous (value TEXT)')
    for (const version of [0, 1, 2, 3, 4, 6]) {
      db.exec('PRAGMA user_version=' + version)
      assert.throws(openDatabase, { code:'database_incompatible', message:/Unsupported database.*Leave that data folder.*separate empty ILSON_HOME/ })
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, version)
      assert.equal(db.prepare('SELECT name FROM sqlite_schema').get()!.name, 'previous')
    }
  } finally { db.close() }
})

test('256 historical connections do not consume unconnected client slots', async t => {
  const f = await setup(t)
  const db = new DatabaseSync(join(f.home, 'state.db'))
  try {
    db.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<256)
      INSERT INTO clients SELECT 'old-'||i,'example','[]','none',NULL FROM n;
      INSERT INTO connections (id,client,label,ceiling,revoked,activated)
        SELECT id,id,id,'{}',1,1 FROM clients;
    `)
    assert.equal((await f.register()).status, 201)
    assert.equal(db.prepare('SELECT count(*) AS n FROM clients').get()?.n, 257)
  } finally { db.close() }
})


test('local issuer includes the actual port by default', async t => {
  const f = await setup(t)
  f.http.close()
  await f.closed
  const db = new DatabaseSync(join(f.home, 'state.db'))
  try {
    assert.equal(db.prepare('SELECT origin FROM issuer').get()?.origin, f.url)
  } finally { db.close() }
  connection(f.home)
  await assert.rejects(startRouter({ local: true, port: 0 }), /different issuer/)
})

test('MCP authenticates before upload, and calls and registration share one cap that /token takes no part in', { timeout: 22000 }, async t => {
  const f = await setup(t)
  const clients = [(await f.issue()).access_token, (await f.issue()).access_token, (await f.issue()).access_token]
  const pending = new Set<ReturnType<typeof request>>()
  function upload(access = '', path = '/mcp') {
    const response = Promise.withResolvers<{ status?: number, retry?: string }>()
    const req = request(f.url + path, { method: 'POST', agent: false,
      headers: { Authorization: 'Bearer ' + access, 'Content-Length': 20 } }, res => {
      res.resume()
      response.resolve({ status: res.statusCode, retry: res.headers['retry-after'] })
    })
    req.on('error', () => response.resolve({}))
    pending.add(req)
    req.flushHeaders()
    return response.promise
  }
  try {
    const before = Date.now()
    assert.equal((await upload()).status, 401)
    assert.ok(Date.now() - before < 3000)
    const first = upload(clients[0])
    for (let i = 1; i < 72; i++) void upload(clients[0])
    assert.deepEqual(await upload(clients[0]), { status: 503, retry: '1' })
    await f.run('enroll')
    void upload('', '/register')
    void upload('', '/token')
    for (let i = 0; i < 71; i++) void upload(clients[1 + i % 2])
    for (const path of ['/mcp', '/register']) assert.deepEqual(await upload(clients[2], path), { status: 503, retry: '1' })
    assert.equal((await f.form({ grant_type: 'refresh_token', client_id: 'x', refresh_token: random() })).status, 401)
    assert.equal((await f.get(resource)).status, 200)
    assert.ok(Date.now() - before < 5000)
    assert.equal((await first).status, 408)
    assert.ok(Date.now() - before >= 14500 && Date.now() - before < 18000)
    await f.checkTools(clients[0]!)
  } finally {
    for (const req of pending) req.destroy()
  }
})

test('the sign-in page speaks the browser\'s first language, runs only its own script and replaces bare texts', async t => {
  const f = await setup(t)
  const visit = (path: string, language: string) => f.get(path, { 'Accept-Language': language, 'CF-Connecting-IP': '192.0.2.1' })
  const { client_id } = await (await f.register({ client_name: '<b>name</b>' })).json() as { client_id: string }
  const start = '/authorize?' + new URLSearchParams({ client_id, response_type: 'code', redirect_uri: callback,
    code_challenge: hash(verifier), code_challenge_method: 'S256' })
  const numbers = new Set<string>()
  for (const [language, words] of [['ko-KR,ko;q=0.9,en;q=0.8', ['lang="ko"', 'PC에서 허용하세요', '허용을 기다리는 중…']],
    ['en-US,ko;q=0.9', ['lang="en"', 'Allow this on your PC']], ['kok,en', ['lang="en"']]] as const) {
    const page = await visit(start, language), html = await page.text()
    assert.equal(page.status, 200)
    for (const word of words) assert.ok(html.includes(word), word)
    assert.ok(!html.includes('<b>') && !html.includes(client_id))
    const policy = page.headers.get('content-security-policy')!
    const nonce = policy.match(/script-src 'nonce-([\w-]{43})'/)?.[1]
    assert.ok(nonce)
    assert.match(policy, /^default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'; base-uri 'none'; form-action 'none'$/)
    assert.doesNotMatch(policy, /unsafe|\*/)
    assert.equal(html.split(`nonce="${nonce}"`).length, 3)
    numbers.add(html.match(/id="number">(\d{3} \d{3})</)![1]!)
  }
  assert.equal(numbers.size, 3)
  const ended = await visit('/authorize/complete?page=' + 'x'.repeat(12), 'ko')
  assert.equal(ended.status, 400)
  assert.match(await ended.text(), /시간이 지났습니다/)
  await f.run('enroll', 'close')
  const closed = await visit(start, 'ko')
  assert.equal(closed.status, 403)
  assert.match(closed.headers.get('content-type')!, /^text\/html/)
  const text = await closed.text()
  assert.match(text, /‘새 연결’을 누르고 ChatGPT에서 다시 연결하세요/)
  assert.ok(!text.includes('<script'))
})

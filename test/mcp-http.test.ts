import assert from 'node:assert/strict'
import tls from 'node:tls'
import { createServer, setGlobalProxyFromEnv } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { createSign, generateKeyPairSync, type KeyPairKeyObjectResult } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { execFileSync } from 'node:child_process'
import { engine, until } from './engine/fixture.ts'
import { prepare, registration, sourceSpec } from '../src/catalog.ts'
import { bridge, grantedRoutes } from '../src/worker/catalog-binding.ts'
import { dispatch } from '../src/worker/catalog-bridge.ts'
import { buildCatalog } from '../src/worker/catalog-discovery.ts'
import { lookup } from '../src/worker/catalog-lookup.ts'
import { httpSpec, sandboxConnection } from '../src/worker/mcp-http.ts'
import { discoverMcp } from '../src/worker/mcp-runtime.ts'
import { localMcp } from '../src/local-mcp.ts'
import { startWebManager } from '../src/web-manager.ts'
import { enter, ownHome } from './manager-session.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { accessToken, login, loginSaved, logout } from '../src/worker/mcp-oauth.ts'

async function fixture(t: TestContext, secure?: { key:string, cert:string }) {
  const root = mkdtempSync(join(tmpdir(),'ilson-http-'))
  const events: string[] = []
  // wall: what a network answers in place of the server.
  const flags = { changed: false, deny: false, requireLogin:false, strange:false, oneSession:false, silentEnd:false, wall:0 }
  const sessions = new Set<string>()
  const server = (secure ? createSecureServer as typeof createServer : createServer)({ ...secure } as object, async (req, res) => {
    if (flags.wall) return void res.writeHead(flags.wall,{ location:'/login','content-type':'text/html' }).end('Please sign in')
    const send = (value: unknown) => {
      res.setHeader('content-type','application/json')
      res.end(JSON.stringify(value))
    }
    let raw = ''
    for await (const b of req) raw += b
    if (req.url?.startsWith('/.well-known/oauth-protected-resource')) {
      return send({ resource: origin + '/mcp', authorization_servers: [origin] })
    }
    if (req.url?.startsWith('/.well-known/oauth-authorization-server')) {
      return send({ issuer: origin, registration_endpoint: origin+'/register', authorization_endpoint: origin+'/authorize',
        token_endpoint: origin+'/token',response_types_supported:['code'],code_challenge_methods_supported:['S256'],
        token_endpoint_auth_methods_supported:['none'],grant_types_supported:['authorization_code','refresh_token'] })
    }
    if (req.url === '/register') return send({ ...JSON.parse(raw), client_id:'test-client' })
    if (req.url === '/token') {
      const body = new URLSearchParams(raw)
      const grant = body.get('grant_type')!
      events.push(grant)
      if (grant === 'authorization_code') {
        assert.equal(body.get('code'),'local-code')
        assert.ok(body.get('code_verifier'))
        return send({ access_token:'synthetic-first',refresh_token:'synthetic-renew',token_type:'Bearer',expires_in:1 })
      }
      assert.equal(body.get('refresh_token'),'synthetic-renew')
      return send({ access_token:'synthetic-second', token_type:'Bearer', expires_in:3600 })
    }
    if (flags.oneSession && req.url === '/mcp' && req.method === 'DELETE') {
      if (flags.silentEnd) return
      sessions.delete(String(req.headers['mcp-session-id']))
      return void res.writeHead(204).end()
    }
    if (req.url !== '/mcp' || req.method !== 'POST') return void res.writeHead(405).end()
    const { method, id, params } = JSON.parse(raw)
    events.push(method)
    if (flags.oneSession && method === 'initialize') {
      if (sessions.size) return void res.writeHead(429).end()
      sessions.add('session-' + events.length)
      res.setHeader('mcp-session-id', [...sessions][0]!)
    }
    if (flags.deny || (flags.requireLogin && req.headers.authorization !== 'Bearer synthetic-second')) return void res.writeHead(401).end('private diagnostic')
    if (id === undefined) return void res.writeHead(202).end()
    const result = method === 'initialize'
      ? { protocolVersion:params.protocolVersion, capabilities:{ tools:{} }, serverInfo:{ name:'local', version:'1' } }
      : method === 'tools/list'
      ? { tools: [{ name:'sample', description: flags.changed ? 'Changed' : 'Find a sample', inputSchema:{ type:'object' } }] }
      : { content:[flags.strange ? { type:'riddle' } : { type:'text',text:'result' }] }
    send({ jsonrpc:'2.0',id,result })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(root,{recursive:true,force:true}) })
  const port = (server.address() as {port:number}).port
  const origin = (secure ? 'https://localhost:' : 'http://127.0.0.1:')+port
  return { root, flags, events, sessions, server, url:new URL(origin+'/mcp') }
}

// A company's certificate and one it signed for localhost. Node reads certificates and does not make them.
function certificates() {
  const der = (tag: number, ...parts: (Uint8Array | string | number[])[]): Buffer => {
    const body = Buffer.concat(parts.map(p => Buffer.from(p as string))), n = body.length
    return Buffer.concat([Buffer.from(n < 128 ? [tag,n] : n < 256 ? [tag,0x81,n] : [tag,0x82,n >> 8,n & 255]),body])
  }
  const oid = (hex: string) => der(6,Buffer.from(hex,'hex')), named = (cn: string) => der(0x30,der(0x31,der(0x30,oid('550403'),der(0x0c,cn))))
  const how = der(0x30,oid('2a8648ce3d040302')), pair = () => generateKeyPairSync('ec',{ namedCurve:'prime256v1' })
  const company = pair(), own = pair()
  const certificate = (subject: string, { publicKey }: KeyPairKeyObjectResult, extension: Buffer) => {
    const body = der(0x30,der(0xa0,der(2,[2])),der(2,[1]),how,named('Test company'),der(0x30,der(0x17,'200101000000Z'),der(0x17,'491231000000Z')),
      named(subject),publicKey.export({ type:'spki',format:'der' }),der(0xa3,der(0x30,extension)))
    const signed = der(0x30,body,how,der(3,[0],createSign('sha256').update(body).sign(company.privateKey)))
    return '-----BEGIN CERTIFICATE-----\n' + signed.toString('base64') + '\n-----END CERTIFICATE-----\n'
  }
  return { ca:certificate('Test company',company,der(0x30,oid('551d13'),der(1,[255]),der(4,der(0x30,der(1,[255]))))),
    secure:{ key:own.privateKey.export({ type:'pkcs8',format:'pem' }) as string,
      cert:certificate('localhost',own,der(0x30,oid('551d11'),der(4,der(0x30,der(0x82,'localhost'))))) } }
}

test('a certificate that Windows trusts is trusted, and one that it does not is named', async t => {
  const known = tls.getCACertificates(), read = tls.getCACertificates, { ca, secure } = certificates()
  t.after(() => tls.setDefaultCACertificates(known))
  let windows: string[] = []
  t.mock.method(tls,'getCACertificates',(kind?: 'system') => kind === 'system' ? windows : read(kind))
  const { url, server } = await fixture(t,secure)
  const found = () => discoverMcp({ http:{ url:url.href },namespace:'test',summary:'Test' })
  await assert.rejects(found(),{ code:'mcp_failed',message:/^The PC does not trust the certificate of the MCP server \(UNABLE_TO_VERIFY_LEAF_SIGNATURE\)[.].*installed in Windows/ })
  windows = [ca]
  assert.deepEqual((await found()).map(tool => tool.name),['sample'])
  // Both addresses of localhost refuse. That error has no words, as the one for a proxy.
  server.close()
  server.closeAllConnections()
  await assert.rejects(found(),{ message:'The MCP server could not be reached' })
})

test('what a network puts in the way of a server is told apart, to agents and on the screens', async t => {
  await engine(t, {}, {}, false, Date.now)
  const { url, flags, server } = await fixture(t)
  const session = await startWebManager(undefined,{ open:async () => {} },{ port:0 })
  t.after(async () => { session.close(); await session.closed })
  const { origin, authorization } = await enter(session.url)
  const call = async (op:string,step:string,input:object) => await (await fetch(origin+'/api',{method:'POST',
    headers:{origin,authorization,'content-type':'application/json'},body:JSON.stringify({op,step,input})})).json() as { value:any,error?:string }
  const source = { http:{ url:url.href },namespace:'sample',summary:'Sample' }, account = { url:url.href,account:'demo' }
  await localMcp('save',{ name:'sample',config:{ url:url.href } })
  const { value:{ items:[{ revision }] } } = await call('mcp','list',{})
  for (const [status, wall, words] of [[407,'proxy',/^The proxy of the network asks for a sign-in \(HTTP 407\)/],
    [302,'redirect',/^The address of the MCP server leads to another address or a web page/],
    [200,'redirect',/^The address of the MCP server leads to another address or a web page/]] as const) {
    flags.wall = status
    await assert.rejects(discoverMcp(source),{ code:'mcp_failed',message:words })
    const { value } = await call('mcp','test',{ name:'sample',revision })
    assert.deepEqual([value.status,value.wall],['failed',wall])
    assert.match(value.reason,words)
    assert.equal((await call('wizard','discover',{ key:null,label:'sample',source })).error,wall)
    if (status === 200) break
    await call('oauth','login',account)
    let state
    while ((state = (await call('oauth','status',account)).value).state === 'pending') await delay(50)
    assert.deepEqual(state,{ saved:false,state:'failed',wall })
  }
  // A proxy that is set for this program refuses before there is a connection to the server.
  server.on('connect',(_, socket) => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'))
  t.after(setGlobalProxyFromEnv({ https_proxy:url.origin }))
  await assert.rejects(discoverMcp({ ...source,http:{ url:'https://mcp.example.com/mcp' } }),{ message:/^The proxy of the network asks for a sign-in/ })
})

test('HTTP catalog input pins just one transport and keeps secrets out of URLs', () => {
  const url = 'https://example.com/mcp'
  for (const choice of ['http://example.com/mcp','https://user:pw@example.com/mcp',url+'?k=example',url+'#hash','file:///bad'])
    assert(!httpSpec.safeParse({url:choice}).success)
  assert(!httpSpec.safeParse({url,auth:{apiKeyEnv:'EXA_API_KEY'}}).success)
  assert(!httpSpec.safeParse({url,headers:{Authorization:'forbidden'}}).success)
  assert(!httpSpec.safeParse({appSandbox:true,url}).success)
  assert(!sourceSpec.safeParse({http:{url},command:'x',args:[],cwd:'x',namespace:'test',summary:'Test',tools:['a']}).success)
  assert.throws(()=>sandboxConnection({mcpEndpoint:url,token:'example'}))
  assert.equal(sandboxConnection({mcpEndpoint:'http://127.0.0.1:1234/mcp',token:'example'}).url.port,'1234')
})

test('Streamable HTTP only lists on prepare and call, never on findTools or listGroups', async t => {
  const {root,url,events,flags} = await fixture(t)
  const source = { http:{ url:url.href }, namespace:'test', summary:'Test', tools:['sample'], isolatedHome:true }
  const {json,digest} = await prepare({mcp:[source]})
  const path = join(root,'catalog.json')
  writeFileSync(path,json)
  const programs = [{name:'catalog-test',path:process.execPath,args:[bridge,path,digest]}]
  const routes = grantedRoutes({commands:'named',programs})
  const catalog = buildCatalog([],routes.map(r=>r.entry),'')
  assert.equal(grantedRoutes({commands:'none',programs}).length,0)
  assert.doesNotMatch(JSON.stringify(routes),/127\.0\.0\.1|http:|apiKeyEnv/)
  const steps = [...events]
  assert.equal(steps.filter(x=>x==='tools/list').length,1)
  assert.match(JSON.stringify(lookup(catalog,'findTools',['sample'])),/sample/)
  assert.match(JSON.stringify(lookup(catalog,'listGroups',[])),/test/)
  assert.deepEqual(events,steps)
  const call = () => dispatch([path,digest,JSON.stringify({name:'sample',namespace:'test',input:{}})])
  assert.equal(await call(),'result')
  flags.strange = true
  await assert.rejects(call(),{code:'mcp_failed',
    message:'The answer of the MCP server could not be read\nThe tool may already have changed something.'})
  flags.changed = true
  await assert.rejects(call(),{code:'changed',message:/definition changed since the owner approved it[^]*was not called/})
  flags.deny = true
  // Neither the address nor the body of the refusal goes on.
  await assert.rejects(call(),{code:'sign_in',message:'The MCP server answered with HTTP 401 Unauthorized. ' +
    'The owner can check its sign-in or key in Ilson\nThe tool was not called.'})
  assert.equal(events.filter(x=>x==='tools/call').length,2)
})

test('each use of an HTTP server ends its session, and does not wait long for a server that leaves that unanswered', async t => {
  const { root, url, flags, sessions } = await fixture(t)
  flags.oneSession = true
  const source = { http:{ url:url.href }, namespace:'test', summary:'Test', tools:['sample'] }
  const { json, digest } = await prepare({ mcp:[source] })
  const path = join(root,'catalog.json')
  writeFileSync(path,json)
  const call = () => dispatch([path,digest,JSON.stringify({name:'sample',namespace:'test',input:{}})])
  for (let i=0; i<2; i++) assert.equal(await call(),'result')
  assert.equal(sessions.size,0)
  flags.silentEnd = true
  const began = performance.now()
  assert.equal(await call(),'result')
  assert.ok(performance.now() - began < 6000)
})

test('a reused HTTP connection ends its session when it has been idle', async t => {
  const f = await engine(t, {}, {}, false, Date.now), c = await f.connect()
  const { url, flags, sessions } = await fixture(t)
  flags.oneSession = true
  const { json, digest } = await prepare({ mcp:[{ http:{ url:url.href }, namespace:'catalog', summary:'Demo',
    tools:['sample'], reuse:true, idleSeconds:1 }] })
  const path = join(f.root,'catalog.json')
  writeFileSync(path,json)
  await f.run(...registration(c.connection,'demo',path,digest))
  const a = await c.add('reader',['--commands','named','--catalog','demo'])
  const run = async (op:string) => (await a.ok('pc_code',{script:
    'const r=await tools.mcp__catalog__sample({op:'+JSON.stringify(op)+',input:{}});return r.error?.message??r.value'})).value
  assert.deepEqual([await run('one'),await run('two')],['result','result'])
  assert.equal(sessions.size,1)
  await until(() => !sessions.size, 8000)
})

test('local manager shares OAuth with CLI, keeps callbacks private and cancels at session close', async t => {
  ownHome(t)
  const { root, url } = await fixture(t)
  const links:URL[] = []
  const session = await startWebManager(undefined, { root, open:async link => { links.push(link) } }, { port:0 })
  t.after(async () => { session.close(); await session.closed })
  const { origin, authorization } = await enter(session.url)
  const target = { url:url.href, account:'demo' }
  const call = async (step:string, input:object = target, status=200) => {
    const response = await fetch(origin+'/api',{method:'POST',
      headers:{origin,authorization,'content-type':'application/json'},
      body:JSON.stringify({op:'oauth',step,input})})
    assert.equal(response.status,status)
    const text = await response.text()
    assert.doesNotMatch(text,/synthetic|authorize|callback|local-code|client_id|token|code_challenge|127\.0\.0\.1/i)
    const value = JSON.parse(text).value
    if (value) assert.deepEqual(Object.keys(value).sort(),['saved','state'])
    return value
  }
  async function waitState(state:string) {
    for (let i=0;i<100;i++) {
      const result = await call('status')
      if (result.state === state) return result.saved
      await delay(50)
    }
    assert.fail('Missing state ' + state)
  }
  async function begin() {
    assert.equal((await call('login')).state,'pending')
    for (let i=0;!links.length && i<100;i++) await delay(50)
    const link = links.shift()!
    assert.equal(link.searchParams.get('code_challenge_method'),'S256')
    const redirect = new URL(link.searchParams.get('redirect_uri')!)
    redirect.searchParams.set('state',link.searchParams.get('state')!)
    redirect.searchParams.set('code','local-code')
    return redirect
  }
  await call('login',{...target,url:url.href+'?bad=1'},400)
  await call('login',{...target,account:'../invalid'},400)
  assert.deepEqual(await call('status'),{saved:false,state:'idle'})
  const first = await begin()
  assert.equal((await call('login',{...target,account:'other'})).state,'busy')
  assert.equal((await call('login')).state,'pending')
  assert.equal((await fetch(first)).status,200)
  assert.equal(await waitState('succeeded'),true)
  assert.ok(loginSaved(url,'demo',root))
  const cancelled = await begin()
  assert.deepEqual(await call('cancel'),{saved:true,state:'cancelled'})
  await assert.rejects(fetch(cancelled))
  const retry = await begin()
  assert.equal((await fetch(retry)).status,200)
  assert.equal(await waitState('succeeded'),true)
  const late = await begin()
  logout(url,'demo',root)
  await fetch(late)
  assert.equal(await waitState('failed'),false)
  assert.equal((await fetch(await begin())).status,200)
  assert.equal(await waitState('succeeded'),true)
  assert.deepEqual(await call('logout'),{saved:false,state:'idle'})
  assert.equal(loginSaved(url,'demo',root),false)
  const last = await begin()
  session.close()
  await session.closed
  await assert.rejects(fetch(last))
  assert.deepEqual(readdirSync(root),[])
})

test('one profile shares OAuth across manager, CLI and isolated catalog execution only', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const { url, flags, events } = await fixture(t)
  flags.requireLogin = true
  const session = await startWebManager(undefined, { open:async link => {
    const redirect = new URL(link.searchParams.get('redirect_uri')!)
    redirect.searchParams.set('state',link.searchParams.get('state')!)
    redirect.searchParams.set('code','local-code')
    assert.equal((await fetch(redirect)).status,200)
  } }, { port:0 })
  t.after(async () => { session.close(); await session.closed })
  const { origin,authorization } = await enter(session.url)
  const oauth = async (step:string) => {
    const res = await fetch(origin+'/api',{method:'POST',
      headers:{origin,authorization,'content-type':'application/json'},
      body:JSON.stringify({op:'oauth',step,input:{url:url.href,account:'demo'}})})
    assert.equal(res.status,200)
    return (await res.json() as { value:{state:string,saved:boolean} }).value
  }
  assert.equal((await oauth('login')).state,'pending')
  for (let i=0; i<150 && (await oauth('status')).state === 'pending'; i++) await delay(50)
  assert.equal((await oauth('status')).state,'succeeded')
  const dir = join(f.home,'oauth')
  const [file] = readdirSync(dir)
  assert.match(file!,/^[a-f0-9]{64}[.]dpapi$/)
  assert.doesNotMatch(readFileSync(join(dir,file!),'utf8'),/synthetic|test-client/)
  const saved = (home:string) => JSON.parse(execFileSync(process.execPath, [
    join(import.meta.dirname,'../src/worker/mcp-oauth.ts'),'status',url.href,'demo',
  ],{env:{...process.env,ILSON_HOME:home},windowsHide:true,encoding:'utf8'})).saved
  assert.equal(saved(f.home),true)
  assert.equal(saved(join(f.root,'another profile')),false)
  const source = { http:{url:url.href,auth:{oauth:'demo'}},namespace:'catalog',summary:'Demo',
    tools:['sample'],isolatedHome:true }
  const {json,digest} = await prepare({mcp:[source]})
  const path = join(f.root,'catalog.json')
  writeFileSync(path,json)
  await f.run(...registration(c.connection,'demo',path,digest))
  const a = await c.add('reader',['--commands','named','--catalog','demo'])
  const run = (op:string) => a.ok('pc_code',{script:
    'const r=await tools.mcp__catalog__sample({op:'+JSON.stringify(op)+',input:{}});return r.error?.message??r.value'})
  // The sign-in has run out, and its renewal does not get through. That is no lost sign-in.
  flags.wall = 407
  assert.match((await run('no-way')).value,/^The proxy of the network asks for a sign-in[^]*was not called/)
  flags.wall = 0
  assert.equal((await run('signed-in')).value,'result')
  assert.equal((await oauth('logout')).saved,false)
  assert.equal(saved(f.home),false)
  assert.match((await run('signed-out')).value,/^The sign-in of this MCP server is missing or no longer valid[^]*was not called/)
  assert.equal(events.filter(x=>x==='tools/call').length,1)
  assert.deepEqual(readdirSync(dir),[])
})

test('owner OAuth uses PKCE, local callback state, encrypted storage and refresh without a browser', async t => {
  const {root,url,events} = await fixture(t)
  const timeout = AbortSignal.timeout(30000)
  let browser: Promise<void> | undefined
  await login(url,'demo',link => {
    browser = (async () => {
      const redirect = new URL(link.searchParams.get('redirect_uri')!)
      assert.equal(redirect.hostname,'127.0.0.1')
      assert.equal(link.searchParams.get('code_challenge_method'),'S256')
      redirect.searchParams.set('code','local-code')
      redirect.searchParams.set('state','wrong')
      assert.equal((await fetch(redirect)).status,400)
      redirect.searchParams.set('state',link.searchParams.get('state')!)
      assert.equal((await fetch(redirect)).status,200)
    })()
  },timeout,root)
  await browser
  assert.equal(readdirSync(root).length,1)
  assert.doesNotMatch(readFileSync(join(root,readdirSync(root)[0]!),'utf8'),/synthetic|test-client/)
  await assert.rejects(accessToken(url,'different',timeout,root))
  await assert.rejects(accessToken(new URL('/other',url),'demo',timeout,root))
  assert.equal(await accessToken(url,'demo',timeout,root),'synthetic-second')
  assert.equal(await accessToken(url,'demo',timeout,root),'synthetic-second')
  assert.deepEqual(events,['authorization_code','refresh_token'])
})

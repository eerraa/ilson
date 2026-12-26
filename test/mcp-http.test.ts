import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { execFileSync } from 'node:child_process'
import { engine } from './engine/fixture.ts'
import { prepare, registration, sourceSpec } from '../src/catalog.ts'
import { bridge, grantedRoutes } from '../src/worker/catalog-binding.ts'
import { dispatch } from '../src/worker/catalog-bridge.ts'
import { buildCatalog } from '../src/worker/catalog-discovery.ts'
import { lookup } from '../src/worker/catalog-lookup.ts'
import { httpSpec, sandboxConnection } from '../src/worker/mcp-http.ts'
import { startWebManager } from '../src/web-manager.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { accessToken, login, loginSaved, logout } from '../src/worker/mcp-oauth.ts'

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'ilson-http-'))
  const events: string[] = []
  const flags = { changed: false, deny: false, requireLogin:false, strange:false }
  const server = createServer(async (req, res) => {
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
    if (req.url !== '/mcp' || req.method !== 'POST') return void res.writeHead(405).end()
    const { method, id, params } = JSON.parse(raw)
    events.push(method)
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
  const origin = 'http://127.0.0.1:'+port
  return { root, flags, events, url:new URL(origin+'/mcp') }
}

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

test('local manager shares OAuth with CLI, keeps callbacks private and cancels at session close', async t => {
  const { root, url } = await fixture(t)
  const links:URL[] = []
  const session = await startWebManager(undefined, { root, open:async link => { links.push(link) } })
  t.after(async () => { session.close(); await session.closed })
  const { origin, hash } = new URL(session.url)
  const target = { url:url.href, account:'demo' }
  const call = async (step:string, input:object = target, status=200) => {
    const response = await fetch(origin+'/api',{method:'POST',
      headers:{origin,authorization:'Bearer '+hash.slice(1),'content-type':'application/json'},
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
  } })
  t.after(async () => { session.close(); await session.closed })
  const { origin,hash } = new URL(session.url)
  const oauth = async (step:string) => {
    const res = await fetch(origin+'/api',{method:'POST',
      headers:{origin,authorization:'Bearer '+hash.slice(1),'content-type':'application/json'},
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

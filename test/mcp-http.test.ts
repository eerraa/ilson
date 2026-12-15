import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { prepare, sourceSpec } from '../src/catalog.ts'
import { bridge, grantedRoutes } from '../src/worker/catalog-binding.ts'
import { dispatch } from '../src/worker/catalog-bridge.ts'
import { buildCatalog } from '../src/worker/catalog-discovery.ts'
import { lookup } from '../src/worker/catalog-lookup.ts'
import { httpSpec, sandboxConnection } from '../src/worker/mcp-http.ts'
import { accessToken, login } from '../src/worker/mcp-oauth.ts'

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'ilson-http-'))
  const events: string[] = []
  const flags = { changed: false, deny: false }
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
    if (flags.deny) return void res.writeHead(401).end('private diagnostic')
    if (id === undefined) return void res.writeHead(202).end()
    const result = method === 'initialize'
      ? { protocolVersion:params.protocolVersion, capabilities:{ tools:{} }, serverInfo:{ name:'local', version:'1' } }
      : method === 'tools/list'
      ? { tools: [{ name:'sample', description: flags.changed ? 'Changed' : 'Find a sample', inputSchema:{ type:'object' } }] }
      : { content:[{ type:'text',text:'result' }] }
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
  flags.changed = true
  await assert.rejects(call(),{code:'changed'})
  flags.deny = true
  await assert.rejects(call(),{code:'mcp_failed'})
  assert.equal(events.filter(x=>x==='tools/call').length,1)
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

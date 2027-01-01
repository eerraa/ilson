// Use the packaged runtime, an isolated home and a private work server port.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.cwd()
const portable = process.argv[2] === '--portable'
const profile = join(root, '..', 'profile')
const home = portable ? join(profile, '.ilson') : join(root, '..', 'web-lifecycle')
assert.equal(process.execPath.toLowerCase(), join(root, 'node.exe').toLowerCase())
if (portable) {
  assert.equal(homedir(), profile)
  assert.equal(process.env.ILSON_HOME, undefined)
} else process.env.ILSON_HOME = home
mkdirSync(home)
const { startWebManager } = await import(pathToFileURL(join(root, 'src/web-manager.ts')))
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const { port } = probe.address()
await new Promise(resolve => probe.close(resolve))
writeFileSync(join(home, 'config.json'), JSON.stringify({ port, shells:{ powershell:null, bash:null } }))
async function open() {
  const session = await startWebManager()
  const { origin, hash } = new URL(session.url)
  const post = (path, body, extra) => fetch(origin + path, { method:'POST',
    headers:{ origin, 'content-type':'application/json', 'sec-fetch-site':'same-origin', ...extra }, body:JSON.stringify(body) })
  // The link of Ilson.exe holds a one-use ticket, which becomes a session.
  const access = await post('/access', { op:'exchange', ticket:hash.slice(1).split('.')[0] })
  assert.equal(access.status, 200, 'access')
  const authorization = 'Bearer ' + (await access.json()).value.session
  async function call(op, step, input) {
    const response = await post('/api', { op, step, input }, { authorization })
    assert.equal(response.status, 200, op)
    return (await response.json()).value
  }
  return { ...session, call }
}
let page = await open()
try {
  const firstPort = new URL(page.url).port
  const concurrent = await open()
  try {
    const secondPort = new URL(concurrent.url).port
    assert.notEqual(secondPort, firstPort)
    assert.equal((await concurrent.call('config')).port, port)
    console.log('PASS concurrent web managers on', firstPort, 'and', secondPort, 'with independent MCP port', port)
  } finally {
    concurrent.close()
    await concurrent.closed
  }
  assert.equal((await page.call('status')).setup.state, 'missing')
  if (portable) {
    const imports = await page.call('imports', 'mcp', {})
    assert.deepEqual(imports.profiles.map(p => p.profile), ['Codex','Claude Code','Antigravity','Pi'])
    assert.deepEqual(imports.items.map(i => i.id), ['example','notes','calendar','wiki'])
    console.log('PASS portable web manager lists only direct registrations in the four agent environments')
    const source = join(root, '..', 'input')
    mkdirSync(join(source, 'demo'), { recursive:true })
    writeFileSync(join(source, 'demo/SKILL.md'), 'Portable sample')
    const plan = await page.call('wizard', 'skills-review', {
      key:null, label:'manuals', source:{ root:source, namespace:'docs' }, selected:['demo'],
    })
    const item = await page.call('library', 'install', { ticket:plan.ticket })
    assert.equal(item.status, 'ok')
    assert.ok(item.file.startsWith(join(home, 'library') + sep))
    assert.deepEqual(item.local.added,['demo'])
    assert.equal((await page.call('local','info',{})).skills,1)
    assert.equal((await page.call('skills','list',{})).items[0].name,'demo')
    assert.deepEqual((await page.call('library', 'list')).items.map(i => i.file), [item.file])
  }
  const input = { action:'address', address:'https://ilson-test.invalid' }
  const review = await page.call('connection', 'preview', input)
  assert.equal(review.status, 'ok')
  assert.equal((await page.call('status')).setup.state, 'missing')
  assert.equal((await page.call('connection', 'apply', { ...input, revision:review.revision })).applied, true)
  assert.deepEqual(await page.call('config'), { publicUrl:input.address, port, dataDir:home, portable })
  assert.equal(await page.call('up'), 'Engine running')
  const initial = await page.call('status')
  assert.equal(initial.router.live, true)
  assert.equal(initial.enrolling, false)
  await page.call('stop')
  assert.equal((await page.call('status')).stopped, true)
  await page.call('resume')
  assert.equal((await page.call('status')).stopped, false)
  await page.call('close')
  await page.closed
  page = await open()
  console.log('Reopened management port', new URL(page.url).port)
  assert.deepEqual((await page.call('status')).router, initial.router)
  await page.call('shutdown')
  assert.equal((await page.call('status')).router.live, false)
} finally {
  page.close()
  await page.closed
  const { cli } = await import(pathToFileURL(join(root, 'src/cli.ts')))
  await cli(['shutdown'])
}
console.log('PASS packaged server setup, start, stop, resume, manager reopen and shutdown')

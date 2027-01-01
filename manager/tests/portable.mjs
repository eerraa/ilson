// Run only on a trusted local build. Check the actual ZIP, including the bundled runtime.
import { checkRuntime } from '../../scripts/runtime-files.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { checkDocs, installedDocs } from '../../scripts/doc-links.mjs'

if (process.argv.length !== 3 || process.platform !== 'win32')
  throw new Error('Usage: node manager/tests/portable.mjs <trusted-zip>')
// The manager that runs with the server ends about a second after it; until then its node.exe cannot be deleted.
function remove(path) {
  for (let left = 50; ; left--) {
    try { return rmSync(path, { recursive:true, force:true }) }
    catch (error) { if (!left || !['EPERM','EBUSY','ENOTEMPTY','EACCES'].includes(error.code)) throw error }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  }
}
const zip = resolve(process.argv[2])
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
assert.equal(readFileSync(zip + '.sha256', 'utf8').trim(), hash(zip) + '  ' + basename(zip))
const temp = resolve(import.meta.dirname, '../../.tmp')
mkdirSync(temp, { recursive:true })
const work = mkdtempSync(join(temp, '포터블 시험-'))
const app = join(work, 'Ilson')
const profile = join(work, 'profile')
const home = join(profile, '.ilson')
const env = { ...process.env, USERPROFILE:profile, HOME:profile, APPDATA:join(profile,'Roaming'),
  LOCALAPPDATA:join(profile,'Local'), TEMP:work, TMP:work,
  DOTNET_ADD_GLOBAL_TOOLS_TO_PATH:'false', DOTNET_GENERATE_ASPNET_CERTIFICATE:'false' }
delete env.ILSON_HOME
const options = { cwd:work, env, windowsHide:true, timeout:120000, encoding:'utf8' }
const node = (...args) => execFileSync(join(app, 'node.exe'), args, { ...options, cwd:app })
function unpack() {
  execFileSync(join(process.env.SystemRoot,'System32','tar.exe'), ['-xf', zip], options)
  assert.equal(node('-p', "require('node:os').homedir()").trim(), profile)
  execFileSync(join(app, 'Ilson.exe'), ['--check'], options)
}
const status = () => JSON.parse(node('src/cli.ts','status','--manager','--json'))
try {
  mkdirSync(profile)
  unpack()
  assert.deepEqual(readdirSync(work).sort(), ['Ilson','profile'])
  checkRuntime(app)
  assert.equal(existsSync(home), false)
  assert.deepEqual(readdirSync(app).sort(), [
    'bin','docs','manager','node_modules','src','package.json','package-lock.json','README.md',
    'README.ko.md','CATALOG.md','CATALOG.ko.md','LICENSE','LICENSE.pi','Ilson.exe','MANAGER.md',
    'MANAGER.ko.md','node.exe','LICENSE.node','PORTABLE.txt',
  ].sort())
  assert.deepEqual(checkDocs(app, installedDocs), [])
  console.log('PASS checksum, clean contents, documentation and isolated portable launcher')
  const setup = (...args) => JSON.parse(node('src/setup.ts',...args))
  assert.match(node('src/setup.ts','--help'), /skills install/)
  const profiles = ['Codex', 'Claude Code', 'Antigravity', 'Pi']
  const url = 'https://example.invalid/mcp'
  const addConfig = (dir, name, mcpServers) => {
    mkdirSync(join(profile,dir), { recursive:true })
    writeFileSync(join(profile,dir,name), JSON.stringify({ mcpServers }))
  }
  mkdirSync(join(profile,'.codex'))
  writeFileSync(join(profile,'.codex/config.toml'), '[mcp_servers.example]\nurl="https://example.invalid/mcp"')
  addConfig('.', '.claude.json', { notes:{url}, 'mcp-panel':{url} })
  addConfig('.gemini/config', 'mcp_config.json', { calendar:{serverUrl:url} })
  addConfig('.pi/agent', 'mcp.json', { wiki:{url} })
  for (const [dir,file] of [['.agents/mcp-panel/profiles','codex.json'],['.cursor','mcp.json'],['.gemini','settings.json']])
    addConfig(dir, file, { ignored:{url} })
  const found = setup('sources')
  assert.deepEqual(found.profiles, profiles.map(profile => ({profile,count:1,available:1})))
  assert.deepEqual(found.mcp.map(item => item.profile), profiles)
  assert.ok(found.mcp.every(item => !item.blocked))
  assert.deepEqual(setup('sources','--profile','Pi').mcp, found.mcp.filter(item => item.profile === 'Pi'))
  assert.equal(existsSync(home),false)
  console.log('PASS portable agent CLI lists only the four native MCP profiles without modifying the home')
  console.log(node(join(import.meta.dirname,'web-lifecycle.mjs'), '--portable').trim())
  assert.equal(setup('library','list').items.length,1)
  assert.deepEqual(setup('skills','installed').items.map(s=>s.name),['demo'])
  const localSkill = join(home,'skills','demo','SKILL.md')
  assert.equal(readFileSync(localSkill,'utf8'),'Portable sample')
  assert.equal(setup('mcp','add','--name','reference','--url',url).status,'ok')
  const localMcp = hash(join(home,'mcp.json'))
  console.log('PASS portable GUI and CLI use the same local settings and reviewed copies')
  assert.ok(existsSync(join(home,'state.db')))
  const config = join(home,'config.json')
  const saved = hash(config)
  const library = join(home,'library')
  const [skill] = readdirSync(library,{recursive:true}).filter(file => file.endsWith('SKILL.md'))
  const installed = join(library,skill)
  rmSync(join(work,'input'), { recursive:true })
  remove(app)
  assert.equal(hash(config), saved)
  assert.equal(readFileSync(installed,'utf8'), 'Portable sample')
  unpack()
  const after = status()
  assert.equal(after.setup.state, 'ready')
  assert.equal(after.router.live, false)
  assert.equal(hash(join(home,'mcp.json')),localMcp)
  assert.equal(readFileSync(localSkill,'utf8'),'Portable sample')
  assert.deepEqual(setup('mcp','list').items.map(item=>item.name),['reference'])
  assert.equal(hash(config), saved)
  assert.equal(readFileSync(installed,'utf8'), 'Portable sample')
  assert.equal(existsSync(join(env.LOCALAPPDATA,'Ilson')), false)
  console.log('PASS same-path replacement preserves settings and the independent skill copy')
  remove(home)
  assert.equal(status().setup.state, 'missing')
  assert.equal(existsSync(library), false)
  console.log('PASS deleting just the isolated profile resets configuration and library')
} finally {
  remove(work)
}

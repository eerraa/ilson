// Use an isolated ilson home, an ephemeral loopback port and test-only startup locations.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { dotnetEnv } from '../dotnet-env.mjs'

const [mode = '--inventory-only', location = resolve(import.meta.dirname, '../..'), ...extra] = process.argv.slice(2)
const firstRun = mode === '--first-run'
const inventory = ['--inventory-only', '--wizard', '--skills', '--manage', '--grants', '--activity', '--connections', '--revoke', '--scope', '--language'].includes(mode)
// --language: display language only. Reads and previews, never a change.
const language = mode === '--language'
const ilson = resolve(location)
if ((!inventory && !firstRun && mode !== '--lifecycle') || extra.length || !existsSync(join(ilson, 'src', 'activity.ts')))
  throw Error('Usage: node manager/tests/check.mjs [--first-run|--connections|--scope|--revoke|--inventory-only|--wizard|--skills|--manage|--grants|--activity|--language|--lifecycle] [<ILSON_APP>]')
const fixture = mkdtempSync(join(tmpdir(), 'ilson checks '))
const env = dotnetEnv(Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^ILSON_/i.test(k))), fixture)
env.ILSON_HOME = join(fixture, 'ilson')
if (process.env.ILSON_CHECK_IMAGES) env.ILSON_CHECK_IMAGES = process.env.ILSON_CHECK_IMAGES
// Fail closed if a CLI call misses the private Startup argument below.
env.NODE_TEST_CONTEXT = 'ilson-manager-check'
const startup = join(fixture, 'startup')
mkdirSync(startup)
// Exit only the isolated supervisor on demand, including after a tray restart.
const fault = `
  import { existsSync, readFileSync, unlinkSync } from 'node:fs'
  import { join } from 'node:path'
  import { pathToFileURL } from 'node:url'
  if (${firstRun} && (process.env.ILSON_HOME !== ${JSON.stringify(env.ILSON_HOME)} ||
      (process.argv[1]?.endsWith('cli.ts') && !['inventory','status','up','start','shutdown'].includes(process.argv[2]))))
    throw Error('Unexpected first-run action')
  if (${inventory} && process.argv[1]?.endsWith('cli.ts') && !['inventory','status'].includes(process.argv[2]) &&
      !(${language} && (process.argv[2] === 'observe' || process.argv[2] === 'logon' && process.argv[3] === 'status')))
    throw Error('Unexpected CLI command during inventory check')
  if (${inventory} && process.argv[1]?.endsWith('catalog.ts')) throw Error('Unexpected catalog CLI')
  // Owner-only details are read in every mode; changes only where a check reviews them.
  if (process.argv[1]?.endsWith('connection-management.ts') &&
      (!${firstRun || ['--connections','--revoke','--scope','--grants'].includes(mode)} && process.argv[2] !== 'inspect' &&
       !(${language} && process.argv[2] === 'preview') ||
       process.env.ILSON_HOME !== ${JSON.stringify(env.ILSON_HOME)}))
    throw Error('Unexpected connection change')
  if (process.argv[1]?.endsWith('activity.ts') && process.argv[2] === 'stop' &&
      (!${mode === '--activity'} || process.env.ILSON_HOME !== ${JSON.stringify(env.ILSON_HOME)}))
    throw Error('Unexpected activity action')
  if (process.argv[1]?.endsWith('grant-management.ts') &&
      (!${mode === '--grants'} && !(${language} && process.argv[2] === 'preview') ||
       process.env.ILSON_HOME !== ${JSON.stringify(env.ILSON_HOME)}))
    throw Error('Unexpected grant change')
  if (process.argv[1]?.endsWith('catalog-management.ts') &&
      (!${mode === '--manage'} || process.env.ILSON_HOME !== ${JSON.stringify(env.ILSON_HOME)}))
    throw Error('Unexpected management call')
  if (${mode === '--skills'} && process.argv[1]?.endsWith('catalog-wizard.ts') &&
      !['skills-list','skills-review','skills-check'].includes(process.argv[2])) throw Error('Unexpected wizard step')
  // --lifecycle signal files: a harness save that fails before anything is written,
  // a CLI from before the harness setting, which leaves it out of the manager status,
  // and a live server whose harnessSupported is the file's content (true, false or anything else as given).
  const harnessSignal = name => ${mode === '--lifecycle'} && process.argv[1] === ${JSON.stringify(join(ilson, 'src','cli.ts'))} &&
    existsSync(join(process.env.ILSON_HOME, name))
  if (process.argv[2] === 'harness' && harnessSignal('test-harness-fail')) process.exit(9)
  if (process.argv[1] === ${JSON.stringify(join(ilson, 'src','cli.ts'))} && ['status','logon'].includes(process.argv[2])) {
    const { cli } = await import(pathToFileURL(process.argv[1]))
    let reply = await cli(process.argv.slice(2), Date.now, ${JSON.stringify(ilson)}, ${JSON.stringify(startup)})
    if (process.argv[3] === '--manager' && harnessSignal('test-harness-old')) {
      const { harnessEnabled, ...older } = JSON.parse(reply)
      reply = JSON.stringify(older)
    }
    if (process.argv[3] === '--manager' && harnessSignal('test-harness-live')) {
      const supported = JSON.parse(readFileSync(join(process.env.ILSON_HOME, 'test-harness-live'), 'utf8'))
      reply = JSON.stringify({ ...JSON.parse(reply), harnessSupported: supported,
        router: { live: true, workers: 1, started: Date.now() } })
    }
    console.log(reply)
    process.exit(0)
  }
  if (process.argv[1]?.endsWith('supervisor.ts') && process.env.ILSON_HOME === ${JSON.stringify(env.ILSON_HOME)}) {
    const signal = join(process.env.ILSON_HOME, 'test-supervisor-exit')
    setInterval(() => {
      if (!existsSync(signal)) return
      unlinkSync(signal)
      process.exit(7)
    }, 100).unref()
  }`
env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(fault).toString('base64')
const reservation = createServer().listen(0,'127.0.0.1')
await once(reservation, 'listening')
console.log('Private loopback port ' + reservation.address().port)
const log = join(env.ILSON_HOME, 'agents', 'test', 'reader')
if (firstRun) env.ILSON_CHECK_PORT = String(reservation.address().port)
else {
  mkdirSync(log, {recursive:true})
  writeFileSync(join(log, 'log.jsonl'), JSON.stringify({time:new Date(), agent:'reader', tool:'pc_read', code:'ok', durationMs:75}) + '\n')
  writeFileSync(join(env.ILSON_HOME, 'config.json'), JSON.stringify({
    port:reservation.address().port,publicUrl:'https://test.example.org'
  }))
}
await new Promise(done => reservation.close(done))
async function run(exe,args) {
  const child = spawn(exe,args,{env,windowsHide:true,stdio:args[1] === 'logon' ? ['ignore','ignore','inherit'] : 'inherit'})
  const [code] = await once(child, 'close')
  if (code !== 0) throw Error('Check failed')
}
// Pre-existing synthetic records. Only --manage can edit the fixture's catalog bindings.
async function seedInventory() {
  process.env.ILSON_HOME = env.ILSON_HOME
  const load = file => import(pathToFileURL(join(ilson, 'src', file)))
  const { openDatabase } = await load('state.ts')
  const { binding, ceilingFolder } = await load('grants.ts')
  const { bridge } = await load('worker/catalog-program.ts')
  const db = openDatabase()
  try {
    const catalog = {name:'catalog-notes',path:process.execPath,args:[bridge,'private-manifest','b'.repeat(64)]}
    const project = join(fixture, 'private-project')
    mkdirSync(project)
    const ceiling = {folders:[{path:project}],write:true,commands:'all',
      programs:[catalog, {...catalog,name:'catalog-spare'}, {name:'catalog-decoy',path:'private-path',args:[]}]}
    if (mode === '--scope' || language) {
      ceiling.folders = [ceilingFolder(db, project, ilson)]
      mkdirSync(join(fixture,'extra'))
    }
    if (mode === '--grants') {
      const { formatManifest } = await load('catalog.ts')
      const { prepareSkills, reviewSkills } = await load('worker/skill-runtime.ts')
      const root = join(fixture, 'guides')
      mkdirSync(join(root,'assembly'), {recursive:true})
      writeFileSync(join(root,'assembly','SKILL.md'), 'Private document only for synthetic tests')
      const bundle = await prepareSkills({namespace:'manuals',root,skills:['assembly']})
      reviewSkills(bundle, true)
      const manifest = formatManifest({format:2,servers:[],bundles:[bundle]})
      const file = join(fixture,'private-manifest.json')
      writeFileSync(file, manifest.json)
      catalog.args = [bridge, file, manifest.digest]
      mkdirSync(join(fixture,'read-only'))
      mkdirSync(join(fixture,'outside'))
      ceiling.folders = [ceilingFolder(db, project, ilson), ceilingFolder(db, join(fixture,'read-only'), ilson)]
      ceiling.programs = [catalog, {name:'report', path:process.execPath, args:['private-argument']}]
    }
    db.exec("INSERT INTO clients VALUES ('test','test','[]','none',NULL)")
    const connection = db.prepare("INSERT INTO connections VALUES (?, 'test', ?, ?, ?, ?)")
    const empty = JSON.stringify({folders:[],programs:[],write:false,commands:'none'})
    connection.run('old','project',empty,1,1)
    connection.run('current','project',JSON.stringify(ceiling),0,1)
    connection.run('pending','검토용',empty,0,0)
    if (mode === '--inventory-only') {
      connection.run('masked','masked',JSON.stringify(ceiling),0,1)
      db.prepare("INSERT INTO grants VALUES ('masked','aaaa-2222',?,'1','2',0,'none','[]',?,?,0,NULL,0)")
        .run(join(project,'masked-private'),Date.now(),Date.now()+3600000)
    }
    const insert = db.prepare("INSERT INTO grants VALUES ('current', ?, 'private-root','1','2',?,?,?,?,?,?,?,0)")
    const time = Date.now()
    for (const [agent,mode] of [['reader','none'],['writer','named'],['builder','all'],['past','named'],['retired','named']]) {
      const names = mode === 'none' ? [] : ['catalog-notes']
      insert.run(agent, +(mode === 'all'), mode, JSON.stringify(names), time-10000,
        time + (agent === 'past' ? -5000 : 3600000), +(agent === 'retired'), agent === 'retired' ? 'private-reason' : null)
      if (names.length) db.prepare('INSERT INTO flags VALUES (?)').run(binding('current',agent,names,ceiling))
    }
    // Place prior grants inside the first allowed folder, as a real ceiling would require.
    if (mode === '--scope' || mode === '--grants' || language) {
      const {path,dev,ino} = ceiling.folders[0]
      db.prepare('UPDATE grants SET root=?,dev=?,ino=?').run(path,dev,ino)
    }
    return db
  } catch (error) { db.close(); throw error }
}

let db, heartbeat, mark
const boot = 'synthetic'
try {
  if (inventory) db = await seedInventory()
  if (['--activity','--connections','--revoke','--scope'].includes(mode)) {
    const load = file => import(pathToFileURL(join(ilson, 'src', file)))
    const { claim, markPrefix } = await load('marks.ts')
    mark = await claim(markPrefix(env.ILSON_HOME), boot)
    const now = Date.now()
    db.prepare('INSERT INTO router (id,boot,pid,started,heartbeat,completed,workers,ended) VALUES(1,?,?,?,?,0,2,0)')
      .run(boot,process.pid,now,now)
    heartbeat = setInterval(() => db.prepare('UPDATE router SET heartbeat=?').run(Date.now()), 500)
  }
  if (mode === '--connections') {
    const { hash, enrollment } = await import(pathToFileURL(join(ilson,'src/state.ts')))
    db.exec("INSERT INTO issuer VALUES(1,'https://test.example.org')")
    const now = Date.now()
    enrollment(db,now+300000)
    for (const [i, code] of ['AAAA-2222','BBBB-3333','CCCC-4444'].entries()) {
      const redirect = 'https://chatgpt.com/callback?private=hidden'
      db.prepare(`INSERT INTO attempts (attempt_hash,display_hash,client,redirect,state,challenge,remote,created,expires)
        VALUES(?,?,'test',?,'private','private','private',?,?)`).run(hash('fixture-'+i),hash(code),redirect,now-(3-i)*1000,now+600000)
    }
    mkdirSync(join(fixture,'demo'))
    mkdirSync(join(fixture,'second'))
  }
  if (['--activity','--revoke','--scope'].includes(mode)) {
    const now = Date.now()
    const { taskMonitor } = await import(pathToFileURL(join(ilson,'src/task-monitor.ts')))
    let clock = now - 1500
    const monitor = taskMonitor(db, boot, () => clock)
    const owner = { incarnation:'synthetic', grant:{connection:'current', agent:'builder'} }
    for (const [id, tool, target] of [['first','pc_exec','reports.export'], ['second','pc_code',''], ['third','pc_exec','manuals.assembly']]) {
      monitor.start(owner, tool, id, () => {}, target)
      if (id === 'third') {
        clock += 231
        monitor.finish(owner,tool,id,'ok')
      }
    }
    if (mode === '--revoke') {
      db.exec("INSERT INTO connections SELECT 'keep',client,'other',ceiling,0,1 FROM connections WHERE id='current'")
      db.exec("INSERT INTO grants SELECT 'keep',agent,root,dev,ino,write,commands,programs,created,expires,ended,reason,journal FROM grants WHERE agent='reader'")
      db.exec("INSERT INTO tokens VALUES('a','current','access',1),('b','current','refresh',2),('c','keep','access',3)")
      monitor.start({ incarnation:'other', grant:{ connection:'keep', agent:'reader' } }, 'pc_exec', 'unrelated', () => {})
    }
    monitor.sync()
    const calls = [['reader','current','pc_write','denied'], ['reader','old','pc_read','ok'],
      ['builder','current','pc_exec','ok'], ['writer','current','pc_read','not_found'],
      ['builder','current','pc_job','withheld'], ['builder','current','pc_edit','cancelled']]
    writeFileSync(join(log,'log.jsonl'), calls.map(([agent,connection,tool,code],i) => JSON.stringify({
      time:new Date(now-i*2000),agent,connection,tool,code,durationMs:75+i,fromScript:i===2,
      ref:i===2 ? db.prepare("SELECT ref FROM manager_tasks WHERE tool='pc_exec' AND ended IS NULL").get().ref : undefined,
      path:'private',op:'private',caller:'private',args:['private'],script:'private'
    })).join('\n') + '\ninvalid\n')
  }
  if (mode === '--wizard') {
    env.CODEX_HOME = join(fixture, 'codex-fixture')
    env.CLAUDE_CONFIG_DIR = join(fixture, 'claude-fixture')
    const script = pathToFileURL(resolve(import.meta.dirname, '../../test/mcp-stdio.fixture.mjs')).href
    writeFileSync(join(fixture, 'demo server.mjs'), `
      import { writeFileSync } from 'node:fs'
      const home = process.env.HOME
      if (!home || !['USERPROFILE','APPDATA','LOCALAPPDATA','TMP','TEMP'].every(k => process.env[k] === home)
          || home === ${JSON.stringify(env.ILSON_HOME)} || process.env.ILSON_HOME
          || process.env.CODEX_HOME || process.env.CLAUDE_CONFIG_DIR) throw Error('Unexpected server profile')
      writeFileSync('discovery-home.txt', home)
      await import(${JSON.stringify(script)})
    `)
  }
  if (mode === '--skills' || mode === '--manage') {
    const root = join(fixture, 'demo skills')
    const alpha = join(root, 'assembly')
    for (const dir of ['references', 'scripts', 'agents', 'assets']) mkdirSync(join(alpha, dir), { recursive: true })
    for (const dir of ['parts', 'unselected', 'no-doc', '.hidden']) mkdirSync(join(root, dir))
    writeFileSync(join(alpha, 'SKILL.md'), '---\ndescription: 조립 순서 검토\n---\n조립 안내 원문')
    writeFileSync(join(root, 'parts', 'SKILL.md'), '---\ndescription: 부품 확인\n---\n부품 목록 원문')
    writeFileSync(join(root, 'unselected', 'SKILL.md'), Buffer.from([0, 255]))
    writeFileSync(join(root, '.hidden', 'SKILL.md'), 'hidden')
    writeFileSync(join(alpha, 'references', 'guide.md'), 'reference-content')
    writeFileSync(join(alpha, 'scripts', 'demo.mjs'), 'throw Error("script must not run")')
    writeFileSync(join(alpha, 'assets', 'sample.txt'), 'asset-content')
    writeFileSync(join(alpha, 'references', 'credentials.json'), 'excluded')
    writeFileSync(join(alpha, 'agents', 'openai.yaml'),
      'dependencies:\n  tools:\n    - type: mcp\n      value: parts-reader\n      url: https://excluded.invalid\n')
  }
  const records = () => ['connections', 'grants', 'flags'].map(table =>
    JSON.stringify(db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()))
  const original = ['--manage','--grants','--activity','--connections','--revoke','--scope'].includes(mode) ? records() : null
  if (mode === '--manage') {
    const { formatManifest } = await import(pathToFileURL(join(ilson, 'src/catalog.ts')))
    const { prepareSkills, reviewSkills } = await import(pathToFileURL(join(ilson, 'src/worker/skill-runtime.ts')))
    for (const [file, skills] of [['first', ['assembly']], ['second', ['assembly', 'parts']]]) {
      const bundle = await prepareSkills({ namespace:'manuals', root:join(fixture,'demo skills'), skills })
      reviewSkills(bundle, true)
      const manifest = formatManifest({format:2, servers:[], bundles:[bundle]})
      writeFileSync(join(fixture, file + '.json'), manifest.json)
    }
    const source = {command:process.execPath, args:['private-fixture-argument'], cwd:fixture,
      summary:'fixture', namespace:'demo', tools:['sample'], isolatedHome:true}
    const entry = {name:'sample', namespace:'demo', summary:'fixture', description:'private description', inputSchema:{type:'object'}}
    writeFileSync(join(fixture, 'mock.json'), formatManifest({format:1, bundles:[],
      servers:[{source, entries:[entry]}]}).json)
  }
  const version = () => db?.prepare('PRAGMA data_version').get().data_version
  const before = version()
  await run('dotnet',['run','--project',join(import.meta.dirname,'ManagerChecks.csproj'),
    '--',process.execPath,ilson,mode,fixture])
  if (firstRun) {
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(join(env.ILSON_HOME, 'state.db'), { readOnly:true })
    for (const table of ['clients','connections','attempts','tokens','grants','flags'])
      if (db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) throw Error('Unexpected first-run data')
    if (db.prepare("SELECT 1 FROM numbers WHERE name='enroll_until'").get()) throw Error('Unexpected enrollment')
    console.log('PASS fresh install made no enrollment, connections, registrations or grant changes')
  }
  if (mode === '--wizard') {
    const { readManifest, entriesOf } = await import(pathToFileURL(join(ilson, 'src/worker/catalog-binding.ts')))
    const { hash } = await import(pathToFileURL(join(ilson, 'src/worker/protocol.ts')))
    const file = join(fixture, 'review.json')
    const entries = entriesOf(readManifest(file, hash(readFileSync(file))))
    if (entries.length !== 1 || entries[0].inputSchema.properties.label.enum[0] !== 'demo')
      throw Error('Unexpected prepared manifest')
    console.log('PASS runtime accepts manifest with selected input, no registration')
  }
  if (mode === '--skills') {
    const load = file => import(pathToFileURL(join(ilson, 'src/worker', file)))
    const { readManifest, entriesOf } = await load('catalog-binding.ts')
    const { hash } = await load('protocol.ts')
    const { readSkill } = await load('skill-runtime.ts')
    const file = join(fixture, 'skills.json')
    const manifest = readManifest(file, hash(readFileSync(file)))
    if (manifest.servers.length || manifest.bundles.length !== 1 ||
        entriesOf(manifest).map(e => e.name).join(',') !== 'assembly,parts') throw Error('Unexpected skill manifest')
    const bundle = manifest.bundles[0]
    const page = await readSkill(bundle, bundle.entries[0], {})
    if (!page.text.includes('조립 안내 원문') || page.mcp.join() !== 'parts-reader' ||
        page.files.map(f => f.path).join(',') !== 'assets/sample.txt,references/guide.md,scripts/demo.mjs')
      throw Error('Runtime scope differs from the reviewed list')
    console.log('PASS runtime reads synthetic skill with exactly the reviewed resources, no registration')
  }
  if (mode === '--grants') {
    // One reviewed ceiling addition, then preview7 replaced by preview8 and preview8 retired.
    // Last, a reviewed scope change turns off file writing and all commands, which ends only the all-commands grant.
    const expected = JSON.parse(original[0])
    const target = expected.find(row => row.id === 'current')
    const ceiling = JSON.parse(target.ceiling)
    const { ceilingFolder } = await import(pathToFileURL(join(ilson,'src/grants.ts')))
    ceiling.folders.push(ceilingFolder(db, join(fixture,'outside'), ilson))
    ceiling.write = false
    ceiling.commands = 'named'
    target.ceiling = JSON.stringify(ceiling)
    const prior = JSON.parse(original[1])
    for (const row of prior) if (row.connection === 'current' && row.agent === 'builder') {
      row.ended = 1
      row.reason = 'outside ceiling'
    }
    const rows = db.prepare('SELECT * FROM grants ORDER BY rowid').all()
    const [replaced, retired] = rows.splice(-2)
    if (records()[0] !== JSON.stringify(expected) || JSON.stringify(rows) !== JSON.stringify(prior) ||
        replaced?.agent !== 'preview7' || replaced.connection !== 'current' || !replaced.ended ||
        replaced.reason !== 'ended by owner' || replaced.write || replaced.commands !== 'named' ||
        replaced.programs !== '["report","catalog-notes"]' ||
        retired?.agent !== 'preview8' || retired.connection !== 'current' || !retired.ended ||
        retired.reason !== 'ended by owner' || retired.write || retired.commands !== 'none' || retired.programs !== '[]' ||
        !retired.root.toLowerCase().endsWith('outside') || retired.created < replaced.created ||
        db.prepare("SELECT count(*) n FROM grants WHERE agent IN ('draft','preview7-2')").get().n)
      throw Error('Unexpected grant scope')
    console.log('PASS only the reviewed ceiling folder and synthetic agents changed, prior grants intact')
  } else if (mode === '--scope') {
    const expected = JSON.parse(original[0])
    const target = expected.find(row => row.id === 'current')
    const previous = JSON.parse(target.ceiling)
    const { ceilingFolder } = await import(pathToFileURL(join(ilson,'src/grants.ts')))
    previous.folders.push(ceilingFolder(db,join(fixture,'extra'),ilson))
    target.ceiling = JSON.stringify({ ...previous, write:false, commands:'named' })
    const grants = JSON.parse(original[1])
    const builder = grants.find(row => row.agent === 'builder')
    builder.ended = 1
    builder.reason = 'outside ceiling'
    if (JSON.stringify(expected) !== records()[0] || JSON.stringify(grants) !== records()[1] ||
        original[2] !== records()[2] || db.prepare('SELECT 1 FROM manager_tasks WHERE requested').get())
      throw Error('Unexpected scope change')
    console.log('PASS updated only the selected scope and ended one incompatible grant, keeping all programs and flags')
  } else if (mode === '--revoke') {
    const expected = JSON.parse(original[0])
    expected.find(row => row.id === 'current').label = '자료_확인'
    expected.find(row => row.id === 'current').revoked = 1
    const grants = JSON.parse(original[1])
    for (const row of grants) if (row.connection === 'current' && !row.ended) {
      row.ended = 1
      row.reason = 'connection revoked'
    }
    const tokens = db.prepare('SELECT connection FROM tokens').all()
    if (JSON.stringify(expected) !== records()[0] || JSON.stringify(grants) !== records()[1] ||
        original[2] !== records()[2] || tokens.length !== 1 || tokens[0].connection !== 'keep' ||
        db.prepare('SELECT 1 FROM manager_tasks WHERE requested').get()) throw Error('Unexpected revocation scope')
    console.log('PASS only the selected connection, its tokens and outstanding grants changed')
  } else if (mode === '--connections') {
    const all = db.prepare('SELECT * FROM connections ORDER BY rowid').all()
    const latest = all.pop()
    const ceiling = JSON.parse(latest.ceiling)
    const attempts = db.prepare('SELECT status,connection FROM attempts ORDER BY created').all()
    if (JSON.stringify(all) !== original[0] || records()[1] !== original[1] || records()[2] !== original[2] ||
        latest.label !== 'demo' || latest.activated || latest.revoked || ceiling.write || ceiling.commands !== 'named' ||
        ceiling.programs.length || ceiling.folders.length !== 2 || ceiling.folders[0].path !== join(fixture,'demo') ||
        ceiling.folders[1].path !== join(fixture,'second') ||
        attempts.map(r => r.status).join() !== 'denied,approved,denied' || attempts[1].connection !== latest.id ||
        db.prepare("SELECT 1 FROM numbers WHERE name='enroll_until'").get()) throw Error('Unexpected approval result')
    console.log('PASS approved just the matching synthetic request, closed enrollment and preserved existing access')
  } else if (mode === '--manage') {
    if (version() === before || JSON.stringify(original) !== JSON.stringify(records()))
      throw Error('Synthetic register/replace/remove did not preserve connections, grants and flags')
    console.log('PASS fixture bindings restored, all grants and flags unchanged')
  } else if (mode === '--activity') {
    const stopped = db.prepare('SELECT tool FROM manager_tasks WHERE requested=1').all()
    if (stopped.length !== 1 || stopped[0].tool !== 'pc_code' || JSON.stringify(records()) !== JSON.stringify(original))
      throw Error('Unexpected stop target or access change')
    console.log('PASS one synthetic stop request, all grants, connections and flags unchanged')
  } else if (inventory) {
    if (version() !== before) throw Error('Database changed during read-only checks')
    console.log('PASS unchanged database')
  }
} finally {
  clearInterval(heartbeat)
  mark?.close()
  db?.close()
  if (firstRun && existsSync(join(env.ILSON_HOME,'state.db'))) {
    await run(process.execPath,[join(ilson,'src','cli.ts'),'shutdown'])
  }
  if (mode === '--lifecycle') {
    try { await run(process.execPath,[join(ilson,'src','cli.ts'),'shutdown']) }
    finally { await run(process.execPath,[join(ilson,'src','cli.ts'),'logon','off','--json']) }
  }
  rmSync(fixture,{recursive:true,force:true,maxRetries:5})
}

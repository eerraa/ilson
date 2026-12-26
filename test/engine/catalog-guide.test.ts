import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { engine, until } from './fixture.ts'

// Run the documented examples verbatim, with only the operator's placeholders
// filled in. Pause PowerShell while the synthetic agent uses its real grant.
test('catalog guide registers, discovers, calls and retires one stdio tool', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect(['--commands', 'named'])
  const agent = 'note-reader'
  const root = resolve(import.meta.dirname, '../..')
  const folder = join(f.root, "private 자료 & '")
  mkdirSync(folder)
  const server = join(folder, 'notes.mjs')
  const fixture = pathToFileURL(join(root, 'test/mcp-stdio.fixture.mjs')).href
  writeFileSync(server, "process.argv.push('synthetic-stdio', 'ok'); await import(" + JSON.stringify(fixture) + ")")
  const guide = readFileSync(join(root, 'CATALOG.md'), 'utf8').split('### Troubleshooting')[0]!
  const blocks = (language: string) => Array.from(guide.matchAll(/\x60{3}(\w+)\r?\n([\s\S]*?)\x60{3}/g))
    .filter(m => m[1] === language).map(m => m[2]!)
  const ps = blocks('powershell')
  const scripts = blocks('js')
  assert.equal(ps.length, 6)
  assert.equal(scripts.length, 2)
  const values: Record<string, string> = {
    'connection-uuid': c.connection, 'approved-project-folder': f.project,
    'fresh-agent-id': agent, 'private-catalog-folder': folder, 'absolute-server-script.mjs': server,
  }
  const marker = join(f.root, 'grant-ready')
  const example = [
    ...ps.slice(0, 4),
    'if ((Get-IlsonCatalogPrograms) -notcontains "catalog-trial") { throw "Registration missing" }',
    'if ((Get-IlsonCatalogGrants).agent -ne $agent) { throw "Grant missing" }',
    '[IO.File]::WriteAllText($env:TEST_MARKER,"ready")',
    'if ([Console]::ReadLine() -ne "continue") { exit 1 }',
    ...ps.slice(4),
    'if ((Get-IlsonCatalogPrograms) -contains "catalog-trial") { throw "Removal failed" }',
  ].join('\n').replace(/<([\w.-]+)>/g, (_, key) => values[key]!.replaceAll("'", "''"))
  const shell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0')
  const child = spawn(join(shell, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', example], {
    cwd: root, windowsHide: true, timeout: 45000, env: {
      ...process.env, ILSON_HOME: f.home, TEST_MARKER: marker, PSModulePath: join(shell, 'Modules'),
      PSModuleAnalysisCachePath: join(f.root, 'ModuleAnalysisCache'),
    },
  })
  const closed = once(child, 'close')
  let diagnostics = ''
  child.stderr.on('data', chunk => { diagnostics += chunk })
  child.stdout.resume()
  const reader = c.client(agent)
  try {
    await until(() => existsSync(marker) || child.exitCode !== null, 25000)
    assert.ok(existsSync(marker), diagnostics)
    const manifest = JSON.parse(readFileSync(join(folder, 'trial.json'), 'utf8'))
    assert.deepEqual(manifest.bundles, [])
    assert.deepEqual(manifest.servers[0].entries.map((e: { name: string }) => e.name), ['read-text'])
    const [grant] = await f.list('grants')
    assert.equal(grant.agent, agent)
    assert.equal(grant.commands, 'named')
    assert.deepEqual(grant.programs, ['catalog-trial'])
    assert.ok(!grant.write && !grant.ended)
    assert.equal((await c.rpc('tools/list', {})).tools.length, 9)
    const discovery = await reader.ok('pc_code', { script: scripts[0] })
    assert.match(discovery.value, /mcp__notes__read_text/)
    assert.match(discovery.value, /label: "demo"/)
    const call = await reader.ok('pc_code', { script: scripts[1] })
    assert.equal(call.value.text, 'value\ndemo')
    assert.ok(call.value.job)
    const events = readFileSync(join(folder, 'events.txt'), 'utf8')
    assert.deepEqual(events.match(/call .+/g), ['call read-text'])
  } finally {
    if (child.exitCode === null && existsSync(marker)) child.stdin.end('continue\n')
    else if (child.exitCode === null) child.kill()
    await closed
  }
  assert.equal(child.exitCode, 0, diagnostics)
  assert.ok((await f.list('grants'))[0].ended)
  assert.deepEqual((await f.list('connections'))[0].ceiling.programs, [])
  await reader.error('pc_code', { script: scripts[0] }, 'denied')
})

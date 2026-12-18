// Optional release check. Requires the same offline npm cache and launchers as install.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dotnetEnv } from '../dotnet-env.mjs'
import { checkDocs, installedDocs } from '../../scripts/doc-links.mjs'

const desktop = process.argv[2] === '--desktop-manager'
if (process.argv.length !== (desktop ? 3 : 2)) throw new Error('Expected [--desktop-manager]')
const root = resolve(import.meta.dirname, '../..')
const temp = join(root, '.tmp')
mkdirSync(temp, { recursive: true })
const fixture = mkdtempSync(join(temp, 'manager-'))
const target = join(fixture, 'app')
const home = join(fixture, 'home')
function run(...args) {
  execFileSync(process.execPath, args, {
    cwd: root, windowsHide: true, stdio: 'inherit', env: dotnetEnv({ ...process.env, ILSON_HOME: home }, fixture),
  })
}
try {
  run('install.mjs', desktop ? '--desktop-manager' : '--manager', '--to', target)
  assert.equal(existsSync(home), false)
  assert.deepEqual(readdirSync(target).sort(), [
    'bin', 'docs', 'node_modules', 'src', 'package.json', 'package-lock.json', 'README.md', 'README.ko.md', 'CATALOG.md', 'CATALOG.ko.md', 'LICENSE.pi',
    'Ilson.exe', 'MANAGER.md', 'MANAGER.ko.md',
    ...(desktop ? ['Ilson.dll', 'Ilson.deps.json', 'Ilson.runtimeconfig.json'] : ['manager', 'node.exe', 'LICENSE.node']),
  ].sort())
  console.log('PASS package contains only the runtime, manager and documentation')
  assert.deepEqual(checkDocs(target, installedDocs), [])
  console.log('PASS installed documents in both languages link to each other and their sections')
  if (desktop) {
    run('manager/tests/check.mjs', '--first-run', target)
    run('manager/tests/check.mjs', '--connections', target)
    run('manager/tests/check.mjs', '--scope', target)
    run('manager/tests/check.mjs', '--revoke', target)
    run('manager/tests/check.mjs', '--inventory-only', target)
    run('manager/tests/check.mjs', '--wizard', target)
    run('manager/tests/check.mjs', '--skills', target)
    run('manager/tests/check.mjs', '--manage', target)
    run('manager/tests/check.mjs', '--grants', target)
    run('manager/tests/check.mjs', '--activity', target)
    run('manager/tests/check.mjs', '--language', target)
  } else {
    const env = { ...process.env, ILSON_HOME: home }
    execFileSync(join(target, 'Ilson.exe'), ['--check'], { cwd:fixture, env, windowsHide:true })
    const web = join(target, 'manager/web')
    const html = readFileSync(join(web, 'index.html'), 'utf8')
    const assets = [...html.matchAll(/(?:href|src)=["'](?:[.]?\/)?([a-z0-9._-]+[.](?:js|css|svg))["']/gi)]
    assert.ok(assets.some(m => m[1].endsWith('.js')) && assets.some(m => m[1].endsWith('.css')))
    for (const [, name] of assets) assert.ok(existsSync(join(web, name)), name)
    for (const name of readdirSync(web)) if (name.endsWith('.js'))
      execFileSync(join(target, 'node.exe'), ['--check', join(web, name)], { env, windowsHide:true })
    execFileSync(join(target,'node.exe'), ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning',
      join(import.meta.dirname,'web-modules.mjs'),web], {env,stdio:'inherit',windowsHide:true})
    console.log('PASS isolated web launcher and assets with no changes to the client home')
    execFileSync(join(target, 'node.exe'), [join(import.meta.dirname, 'web-lifecycle.mjs')], {
      cwd:target, env, stdio:'inherit', windowsHide:true, timeout:90000,
    })
    // Catalog programs bind the absolute Node and bridge paths. Run the
    // manager, router and workers from this same temporary package, including
    // the tests' relative imports. Never copy test files into a shipping build.
    const suites = ['web-manager.test.ts', 'mcp-http.test.ts', 'owner-imports.test.ts', 'setup.test.ts', 'picker.test.ts', 'forward-port.test.ts']
    mkdirSync(join(target, 'test/engine'), { recursive:true })
    for (const file of [...suites, 'fixture.ts', 'engine/fixture.ts', 'mcp-stdio.fixture.mjs'])
      copyFileSync(join(root, 'test', file), join(target, 'test', file))
    execFileSync(join(target, 'node.exe'), ['--test', ...suites.map(file => join('test', file))], {
      cwd:target, env, stdio:'inherit', windowsHide:true, timeout:120000,
    })
  }
  assert.equal(existsSync(home), false)
} finally {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 })
}

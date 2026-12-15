// Optional release check. Requires the same offline npm cache and launchers as install.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dotnetEnv } from '../dotnet-env.mjs'
import { checkDocs, installedDocs } from '../../scripts/doc-links.mjs'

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
  run('install.mjs', '--manager', '--to', target)
  assert.equal(existsSync(home), false)
  assert.deepEqual(readdirSync(target).sort(), [
    'bin', 'docs', 'node_modules', 'src', 'package.json', 'package-lock.json', 'README.md', 'README.ko.md', 'CATALOG.md', 'CATALOG.ko.md', 'LICENSE.pi',
    'Ilson.exe', 'Ilson.dll', 'Ilson.deps.json', 'Ilson.runtimeconfig.json', 'MANAGER.md', 'MANAGER.ko.md',
  ].sort())
  console.log('PASS package contains only the runtime, manager and documentation')
  assert.deepEqual(checkDocs(target, installedDocs), [])
  console.log('PASS installed documents in both languages link to each other and their sections')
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
  assert.equal(existsSync(home), false)
} finally {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 })
}

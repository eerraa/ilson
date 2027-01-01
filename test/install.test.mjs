import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { checkDocs, installedGuide, serverDocs } from '../scripts/doc-links.mjs'

const root = resolve(import.meta.dirname, '..')

function fixture(t) {
  // Keep the staged runtime outside the checkout so it cannot resolve missing dependencies there.
  const folder = mkdtempSync(join(tmpdir(), 'ilson-install 한 & '))
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(folder, 'home')
  const target = join(folder, 'release')
  const run = (args, env = {}, cwd = folder) => spawnSync(process.execPath, args, {
    cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, ILSON_HOME: home, ...env },
  })
  const install = (to = target, env) => run([join(root, 'install.mjs'), '--to', to], env)
  return { folder, home, target, run, install }
}

test('offline install stages only the runtime and can use an isolated home', t => {
  const { home, target, run, install } = fixture(t)
  const result = install()
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!existsSync(home))
  assert.deepEqual(readdirSync(target).sort(),
    ['CATALOG.ko.md', 'CATALOG.md', 'LICENSE', 'LICENSE.pi', 'README.ko.md', 'README.md', 'bin', 'docs', 'node_modules', 'package-lock.json', 'package.json', 'src'])
  assert.deepEqual(checkDocs(target, serverDocs), [])
  assert.deepEqual(readdirSync(join(target, 'docs')).sort(), serverDocs.flat().filter(f => f.startsWith('docs/')).map(f => f.slice(5)).sort())
  for (const file of serverDocs.flat()) {
    assert.equal(readFileSync(join(target, file), 'utf8'), installedGuide(readFileSync(join(root, file), 'utf8'), false))
  }
  assert.deepEqual(readdirSync(join(target, 'bin')).sort(), ['launcher.exe', 'logon.exe', 'tools'])
  assert.deepEqual(readdirSync(join(target, 'bin/tools')).sort(), ['LICENSE.ripgrep', 'LICENSE.tunnel-client', 'LICENSES.tunnel-client.txt', 'NOTICE.tunnel-client', 'rg.exe', 'tunnel-client-runtime.exe'])
  for (const file of ['package.json', 'package-lock.json', 'LICENSE', 'LICENSE.pi', 'bin/launcher.exe', 'bin/logon.exe', 'bin/tools/rg.exe', 'bin/tools/LICENSE.ripgrep', 'bin/tools/tunnel-client-runtime.exe',
    'src/worker/volume.js', 'src/worker/sandbox.ts', 'src/worker/main.ts', 'src/supervisor.ts',
    'src/worker/catalog-lookup.ts', 'src/activity.ts', 'src/grant-management.ts', 'src/connection-management.ts',
    'src/catalog-management.ts', 'src/catalog-wizard.ts']) {
    assert.deepEqual(readFileSync(join(target, file)), readFileSync(join(root, file)))
  }
  // Compare the complete installed source, independently of the installer's directory list.
  const sourceFiles = folder => readdirSync(join(folder, 'src'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => relative(folder, join(entry.parentPath, entry.name))).sort()
  const expected = sourceFiles(root).filter(file => file !== join('src', 'web-manager.ts') &&
    !file.startsWith(join('src', 'guidance', 'upstream') + sep))
  assert.deepEqual(sourceFiles(target), expected)
  for (const file of expected) assert.deepEqual(readFileSync(join(target, file)), readFileSync(join(root, file)), file)
  const { dependencies } = JSON.parse(readFileSync(join(target, 'package.json')))
  for (const name of Object.keys(dependencies)) assert.ok(existsSync(join(target, 'node_modules', name, 'package.json')))
  assert.deepEqual(readdirSync(join(target, 'node_modules'), { recursive: true }).filter(f => /\.(?:map|d\.[cm]?ts)$/.test(f)), [])
  // Check the entire dev-only dependency tree. A direct devDependency may also
  // be required at runtime (protobufjs requires @types/node through Pi).
  const { packages } = JSON.parse(readFileSync(join(target, 'package-lock.json')))
  assert.equal(packages['node_modules/typescript'].dev, true)
  for (const [path, info] of Object.entries(packages)) {
    if (info.dev) assert.ok(!existsSync(join(target, path, 'package.json')), path)
  }
  const check = run(['--input-type=module', '-e', [
    "import { cli } from './src/cli.ts'",
    "import { openIlsonTask } from './src/pi-task.ts'",
    "import { hostVerifierRequest } from './src/verifier-ipc.ts'",
    "import { initHostVerifier } from './src/verifier.ts'",
    "import { workHooks } from './src/core/work.ts'",
    "if (![openIlsonTask,hostVerifierRequest,initHostVerifier,workHooks().admit].every(f => typeof f === 'function')) throw Error('Missing host API')",
    "import { runManagedHost } from './src/managed-pi-host.ts'",
    "if (typeof runManagedHost !== 'function') throw Error('Missing managed host')",
    "import { codexGuidance } from './src/codex-guidance.ts'",
    "if (!codexGuidance('gpt-6.3-astra', 'persistent').includes('# Persistent mode')) throw Error('Missing guidance')",
    "console.log(await cli(['status', '--json'], Date.now, process.cwd(), process.cwd()))",
  ].join('\n')], {}, target)
  assert.equal(check.status, 0, check.stderr)
  const status = JSON.parse(check.stdout)
  assert.equal(status.router.live, false)
  assert.equal(status.logon.enabled, false)
  assert.ok(status.logon.command.includes(join(target, 'src/supervisor.ts')))
  assert.ok(status.logon.command.includes(home))

  // sandbox.ts needs a worker port. Exercise the actual installed QuickJS helpers without any grants.
  const discovery = run(['--input-type=module', '-e', `
    import { once } from 'node:events'
    import { Worker } from 'node:worker_threads'
    import { scriptTools } from './src/tools.ts'
    const worker = new Worker(new URL('./src/worker/sandbox.ts', import.meta.url), {
      execArgv: [],
      workerData: {
        script: 'return [await listGroups(), await findTools("pc_read", {namespace:"ilson",limit:1})]',
        store: {}, tools: scriptTools, routes: [], maxCalls: 512, requestBytes: 1048576,
      },
    })
    try {
      const [{ result }] = await once(worker, 'message', { signal: AbortSignal.timeout(15000) })
      if (!result?.ok) throw new Error(JSON.stringify(result?.error ?? 'Unexpected tool call'))
      console.log(JSON.stringify(result.value))
    } finally {
      await worker.terminate()
    }
  `], {}, target)
  assert.equal(discovery.status, 0, discovery.stderr)
  const [groups, hits] = JSON.parse(discovery.stdout)
  assert.deepEqual(groups, { total: 0, groups: [] })
  assert.deepEqual(hits.map(hit => hit.name), ['pc_read'])

  // The commands a help text shows can be pasted in this folder. The app has its own Node there, which a shell finds only with .\ in front.
  const commands = () => [['src/setup.ts', '--help'], ['src/guidance-cli.ts'], ['src/worker/mcp-oauth.ts']].map(args => {
    const { stdout, stderr } = run(args, {}, target)
    return [...new Set((stdout + stderr).match(/\S+(?= src\/)/g))]
  })
  assert.deepEqual(commands(), [['node'], ['node'], ['node']])
  writeFileSync(join(target, 'node.exe'), '')
  assert.deepEqual(commands(), [['.\\node.exe'], ['.\\node.exe'], ['.\\node.exe']])
})

test('refuses relative destinations and never replaces existing folders', t => {
  const { folder, target, install } = fixture(t)
  assert.match(install('release').stderr, /Usage/)
  mkdirSync(target)
  writeFileSync(join(target, 'owner.txt'), 'keep')
  assert.match(install().stderr, /already exists/)
  assert.equal(readFileSync(join(target, 'owner.txt'), 'utf8'), 'keep')
  assert.deepEqual(readdirSync(folder), ['release'])
})

test('an empty npm cache leaves no partial release or staging directory, and one left by a cut-off setup is only named', t => {
  const { folder, target, install } = fixture(t)
  const left = join(folder, '.ilson-install-cut')
  mkdirSync(left)
  const result = install(target, { npm_config_cache: join(folder, 'empty-cache') })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /ENOTCACHED|only-if-cached/)
  assert.ok(!existsSync(target))
  assert.ok(result.stderr.includes(left), result.stderr)
  assert.deepEqual(readdirSync(folder).filter(file => file.startsWith('.ilson-install-')), ['.ilson-install-cut'])
})

test('server, protocol, lockfile and download links share one version', () => {
  const read = file => readFileSync(join(root, file), 'utf8')
  const { version } = JSON.parse(read('package.json')), lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
  for (const file of ['src/runtime/router.ts', 'src/worker/mcp-runtime.ts'])
    assert.ok(read(file).includes(`version: '${version}'`), `${file} reports another version`)
  for (const file of ['README.md', 'README.ko.md'])
    assert.ok(read(file).includes(`Ilson-${version}-portable-windows-x64.zip`), `${file} names another package`)
})

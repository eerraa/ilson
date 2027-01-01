// Prepare a new release side by side. Switching the service and startup registration
// is a separate operator action, so the old release remains available for rollback.
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { installedGuide, serverDocs } from './scripts/doc-links.mjs'
import { checkTools, tools } from './scripts/get-tools.mjs'
import { checkRuntime, sourceDirs } from './scripts/runtime-files.mjs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

async function install() {
  const { values: { to, manager } } = parseArgs({ options: { to: { type: 'string' }, manager: { type: 'boolean' } } })
  if (!to || !/^[a-z]:[\\/]/i.test(to)) throw new Error('Usage: node install.mjs --to <new absolute directory>')
  const target = resolve(to)
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('Destination already exists. Choose a new directory.')

  const source = import.meta.dirname, prefix = join(dirname(target), '.ilson-install-')
  // A setup that was cut off leaves its folder behind. Another one may be running, so it is named and never deleted.
  for (const name of readdirSync(dirname(target))) {
    const left = join(dirname(target), name)
    if (left.startsWith(prefix)) console.warn('Temporary folder of another setup: ' + left + '\nIf no setup is running, delete it.')
  }
  const stage = mkdtempSync(prefix)
  function copy(file) {
    const path = join(source, file)
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + file)
    copyFileSync(path, join(stage, file), constants.COPYFILE_EXCL)
  }
  try {
    for (const file of ['package.json', 'package-lock.json', 'LICENSE', 'LICENSE.pi']) copy(file)
    if (!lstatSync(join(source, 'docs')).isDirectory()) throw new Error('Expected a docs directory')
    mkdirSync(join(stage, 'docs'))
    for (const file of serverDocs.flat()) {
      const path = join(source, file)
      if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + file)
      writeFileSync(join(stage, file), installedGuide(readFileSync(path, 'utf8'), manager), { flag: 'wx' })
    }
    mkdirSync(join(stage, 'bin'))
    for (const file of ['bin/launcher.exe', 'bin/logon.exe']) copy(file)
    checkTools(join(source, 'bin'))
    mkdirSync(join(stage, 'bin/tools'))
    for (const [, file] of tools) copy('bin/tools/' + file)
    for (const dir of sourceDirs) {
      const path = join(source, dir)
      if (!lstatSync(path).isDirectory()) throw new Error('Expected a directory: ' + dir)
      mkdirSync(join(stage, dir))
      for (const file of readdirSync(path)) {
        if (file.endsWith('.ts') && (manager || file !== 'web-manager.ts')) copy(join(dir, file))
      }
    }
    copy('src/worker/volume.js')
    const guidance = join(source, 'src/guidance')
    if (!lstatSync(guidance).isDirectory()) throw new Error('Expected the Ilson guidance directory')
    for (const file of ['profiles.json', 'NOTICE.txt', ...readdirSync(guidance).filter(f => /^[a-z0-9][a-z0-9.-]*\.md$/.test(f))])
      copy(join('src/guidance', file))

    checkRuntime(stage)

    // Invoke npm through Node directly, including when the path contains shell metacharacters.
    const npm = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    execFileSync(process.execPath, [npm, 'ci', '--offline', '--omit=dev', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-update-notifier', '--logs-max=0'], { cwd: stage, windowsHide: true })
    // Source maps and type declarations are never loaded at run time, yet are more than half of all files.
    // Madang hashes every installed file when the owner registers Ilson, so they cost more than disk space.
    for (const file of readdirSync(join(stage, 'node_modules'), { recursive: true, withFileTypes: true }))
      if (file.isFile() && /\.(?:map|d\.[cm]?ts)$/.test(file.name)) rmSync(join(file.parentPath, file.name))
    execFileSync(process.execPath, ['--input-type=module', '-e', [
      "import './src/cli.ts'", "import './src/effort.ts'", "import './src/harness/pi.ts'", "import './src/harness/pi-ilson.ts'", "import './src/router.ts'", "import './src/worker/code.ts'", "import './src/catalog.ts'",
      "import './src/worker/catalog-lookup.ts'", "import './src/activity.ts'", "import './src/grant-management.ts'",
      "import './src/connection-management.ts'", "import './src/catalog-management.ts'", "import './src/catalog-wizard.ts'",
      // Exercise lazy entry points and the model exchange from the offline stage.
      "import './src/host-child.ts'", "import './src/grant-stop.ts'", "import './src/pi-task.ts'", "import './src/verifier.ts'", "import './src/verifier-ipc.ts'",
      "import './src/harness/managed-cli.ts'", "import './src/harness/transports/files.ts'",
      "import { workHooks } from './src/core/work.ts'", "workHooks()",
      "import './src/codex-guidance.ts'", "import './src/managed-pi-host.ts'",
      "import '@modelcontextprotocol/client/stdio'", "import '@modelcontextprotocol/client/validators/ajv'", "import 'sharp'",
      "import { loadQuickJSWasm } from '@earendil-works/pi-codemode'", 'await loadQuickJSWasm()',
    ].join('\n')], { cwd: stage, windowsHide: true })
    if (manager) {
      const { installManager } = await import('./manager/install.mjs')
      installManager(stage)
    }
    renameSync(stage, target)
  } catch (error) {
    rmSync(stage, { recursive: true, force: true, maxRetries: 5 })
    throw error
  }
  console.log('Installed ilson in ' + target)
}

try { await install() } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}

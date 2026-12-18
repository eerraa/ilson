// Prepare a new release side by side. Switching the service and startup registration
// is a separate operator action, so the old release remains available for rollback.
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { installedGuide, serverDocs, svgFiles } from './scripts/doc-links.mjs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

async function install() {
  const { values: { to, manager, 'desktop-manager': desktop } } = parseArgs({ options: {
    to: { type: 'string' }, manager: { type: 'boolean' }, 'desktop-manager': { type: 'boolean' },
  } })
  if (manager && desktop) throw new Error('Choose one manager')
  if (!to || !/^[a-z]:[\\/]/i.test(to)) throw new Error('Usage: node install.mjs --to <new absolute directory>')
  const target = resolve(to)
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('Destination already exists. Choose a new directory.')

  const source = import.meta.dirname
  const stage = mkdtempSync(join(dirname(target), '.ilson-install-'))
  function copy(file) {
    const path = join(source, file)
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + file)
    copyFileSync(path, join(stage, file), constants.COPYFILE_EXCL)
  }
  try {
    for (const file of ['package.json', 'package-lock.json', 'LICENSE.pi']) copy(file)
    if (!lstatSync(join(source, 'docs')).isDirectory()) throw new Error('Expected a docs directory')
    mkdirSync(join(stage, 'docs'))
    for (const file of serverDocs.flat()) {
      const path = join(source, file)
      if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + file)
      writeFileSync(join(stage, file), installedGuide(readFileSync(path, 'utf8'), manager || desktop), { flag: 'wx' })
    }
    if (!lstatSync(join(source, 'docs/svg')).isDirectory()) throw new Error('Expected SVG documentation')
    mkdirSync(join(stage, 'docs/svg'))
    for (const file of svgFiles) copy(join('docs/svg', file))
    mkdirSync(join(stage, 'bin'))
    for (const file of ['bin/launcher.exe', 'bin/logon.exe']) copy(file)
    for (const dir of ['src', 'src/worker']) {
      const path = join(source, dir)
      if (!lstatSync(path).isDirectory()) throw new Error('Expected a directory: ' + dir)
      mkdirSync(join(stage, dir))
      for (const file of readdirSync(path)) {
        if (file.endsWith('.ts') && (manager || file !== 'web-manager.ts')) copy(join(dir, file))
      }
    }
    copy('src/worker/volume.js')

    // Invoke npm through Node directly, including when the path contains shell metacharacters.
    const npm = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    execFileSync(process.execPath, [npm, 'ci', '--offline', '--omit=dev', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-update-notifier', '--logs-max=0'], { cwd: stage, windowsHide: true })
    execFileSync(process.execPath, ['--input-type=module', '-e', [
      "import './src/cli.ts'", "import './src/effort.ts'", "import './src/pi.ts'", "import './src/pi-ilson.ts'", "import './src/router.ts'", "import './src/worker/code.ts'", "import './src/catalog.ts'",
      "import './src/worker/catalog-lookup.ts'", "import './src/activity.ts'", "import './src/grant-management.ts'",
      "import './src/connection-management.ts'", "import './src/catalog-management.ts'", "import './src/catalog-wizard.ts'",
      "import '@modelcontextprotocol/client/stdio'", "import '@modelcontextprotocol/client/validators/ajv'", "import 'sharp'",
      "import { loadQuickJSWasm } from '@earendil-works/pi-codemode'", 'await loadQuickJSWasm()',
    ].join('\n')], { cwd: stage, windowsHide: true })
    if (manager || desktop) {
      const { installManager } = await import('./manager/install.mjs')
      installManager(stage, desktop)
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

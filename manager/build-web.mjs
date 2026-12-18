// Builds Ilson.exe, the thin launcher of the local web manager, into the installer's staging directory.
// Needs rustc (no crates) and the Windows SDK rc.exe for the icon and version information.
// Every intermediate file stays in a private temporary directory; the stage receives Ilson.exe only.
import { spawnSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const root = dirname(import.meta.dirname)

function resourceCompiler() {
  const kits = join(process.env['ProgramFiles(x86)'] ?? process.env.ProgramFiles ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin')
  const arch = process.arch === 'ia32' ? 'x86' : process.arch
  const versions = existsSync(kits) ? readdirSync(kits).filter(name => /^\d+(\.\d+)*$/.test(name)) : []
  versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  return versions.map(version => join(kits, version, arch, 'rc.exe')).find(existsSync) ?? 'rc.exe'
}

function run(program, args, cwd, what) {
  const result = spawnSync(program, args, { cwd, stdio: 'inherit', windowsHide: true })
  if (result.error) throw new Error(`${what} could not be started: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${what} failed with exit code ${result.status}`)
}

export function buildWebLauncher(stage) {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const numbers = String(version).split('.')
  if (numbers.length !== 3 || numbers.some(n => !/^\d+$/.test(n) || Number(n) > 65535)) {
    throw new Error('package.json version must be major.minor.patch for the Ilson.exe version information')
  }
  const work = mkdtempSync(join(tmpdir(), 'ilson-web-launcher-'))
  try {
    copyFileSync(join(import.meta.dirname, 'Console.ico'), join(work, 'Console.ico'))
    const rc = readFileSync(join(root, 'launcher', 'web.rc.in'), 'utf8')
      .replaceAll('@version@', version).replaceAll('@numbers@', numbers.join(','))
    if (rc.includes('@')) throw new Error('Unfilled placeholder in launcher/web.rc.in')
    writeFileSync(join(work, 'web.rc'), rc)
    // Relative names keep non-ASCII temporary paths out of the resource script.
    run(resourceCompiler(), ['/nologo', '/fo', 'web.res', 'web.rc'], work, 'rc.exe')
    run('rustc', [
      '--edition', '2021', '-O', '--crate-name', 'ilson',
      '-C', 'panic=abort', '-C', 'codegen-units=1', '-C', 'strip=symbols',
      // No dependency on the Visual C++ redistributable.
      '-C', 'target-feature=+crt-static',
      '--remap-path-prefix', root + '=/ilson',
      '-C', 'link-arg=' + join(work, 'web.res'),
      // Load the remaining system DLL imports from System32 only.
      '-C', 'link-arg=/DEPENDENTLOADFLAG:0x800',
      join(root, 'launcher', 'web.rs'), '-o', join(work, 'Ilson.exe'),
    ], work, 'rustc')
    copyFileSync(join(work, 'Ilson.exe'), join(stage, 'Ilson.exe'), constants.COPYFILE_EXCL)
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  }
}

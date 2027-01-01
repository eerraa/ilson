// Builds Ilson-Setup.exe, the self-contained installer bootstrap (launcher/setup.rs).
// It embeds node.exe from the staged application, manager/setup.mjs from the source tree and the payload that
// manager/setup-pack.mjs writes from the stage, each with a SHA-256 digest the bootstrap checks after extraction.
// Needs rustc (no crates) and the Windows SDK rc.exe. Every intermediate file stays in a private temporary
// directory; the only file written outside it is `output`, which must not exist yet.
import { spawnSync } from 'node:child_process'
import { checkRuntime } from '../scripts/runtime-files.mjs'
import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pack } from './setup-pack.mjs'

const root = dirname(import.meta.dirname)

function resourceCompiler() {
  const kits = join(process.env['ProgramFiles(x86)'] ?? process.env.ProgramFiles ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin')
  const arch = process.arch === 'ia32' ? 'x86' : process.arch
  const versions = existsSync(kits) ? readdirSync(kits).filter(name => /^\d+(\.\d+)*$/.test(name)) : []
  versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  return versions.map(version => join(kits, version, arch, 'rc.exe')).find(existsSync) ?? 'rc.exe'
}

// Process-only settings for every tool this build starts; the permanent Windows environment is never touched.
function toolEnv(extra = {}) {
  return { ...process.env, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false', ...extra }
}

function run(program, args, cwd, what, env = toolEnv()) {
  const result = spawnSync(program, args, { cwd, env, stdio: 'inherit', windowsHide: true })
  if (result.error) throw new Error(`${what} could not be started: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${what} failed with exit code ${result.status}`)
}

function sha256(path) {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(1 << 20)
  const fd = openSync(path, 'r')
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

export function buildSetup(stage, output) {
  stage = resolve(stage)
  output = resolve(output)
  if (!statSync(join(stage, 'node.exe'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('The stage has no node.exe; build it with --manager first')
  }
  if (existsSync(output)) throw new Error(`${output} already exists; Ilson-Setup.exe is never overwritten`)
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  checkRuntime(stage)
  const app = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'))
  if (app.name !== 'ilson' || app.version !== version) throw new Error('Build the stage and setup from the same Ilson version')
  const numbers = String(version).split('.')
  if (numbers.length !== 3 || numbers.some(n => !/^\d+$/.test(n) || Number(n) > 65535)) {
    throw new Error('package.json version must be major.minor.patch for the Ilson-Setup.exe version information')
  }
  const work = mkdtempSync(join(tmpdir(), 'ilson-setup-build-'))
  try {
    const files = join(work, 'files')
    mkdirSync(files)
    copyFileSync(join(stage, 'node.exe'), join(files, 'node.exe'), constants.COPYFILE_EXCL)
    copyFileSync(join(import.meta.dirname, 'setup.mjs'), join(files, 'setup.mjs'), constants.COPYFILE_EXCL)
    pack(stage, join(files, 'payload.gz'))
    if (!statSync(join(files, 'payload.gz'), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('setup-pack.mjs did not write the payload')
    }
    if (!isAbsolute(files) || /[\r\n"]/.test(files)) throw new Error('Unusable temporary directory for the build')

    copyFileSync(join(import.meta.dirname, 'Console.ico'), join(work, 'Console.ico'))
    const rc = readFileSync(join(root, 'launcher', 'setup.rc.in'), 'utf8')
      .replaceAll('@version@', version).replaceAll('@numbers@', numbers.join(','))
    if (rc.includes('@')) throw new Error('Unfilled placeholder in launcher/setup.rc.in')
    writeFileSync(join(work, 'setup.rc'), rc)
    // Relative names keep non-ASCII temporary paths out of the resource script.
    run(resourceCompiler(), ['/nologo', '/fo', 'setup.res', 'setup.rc'], work, 'rc.exe')

    // The digests are computed here, from the files rustc embeds, and compiled in as constants.
    const env = toolEnv({
      ILSON_SETUP_FILES: files,
      ILSON_SETUP_VERSION: version,
      ILSON_SETUP_NODE_SHA256: sha256(join(files, 'node.exe')),
      ILSON_SETUP_SCRIPT_SHA256: sha256(join(files, 'setup.mjs')),
      ILSON_SETUP_PAYLOAD_SHA256: sha256(join(files, 'payload.gz')),
    })
    run('rustc', [
      '--edition', '2021', '-O', '--crate-name', 'ilson_setup',
      '-C', 'panic=abort', '-C', 'codegen-units=1', '-C', 'strip=symbols',
      // No dependency on the Visual C++ redistributable.
      '-C', 'target-feature=+crt-static',
      '--remap-path-prefix', root + '=/ilson',
      '--remap-path-prefix', work + '=/build',
      '-C', 'link-arg=' + join(work, 'setup.res'),
      // Load the remaining system DLL imports from System32 only.
      '-C', 'link-arg=/DEPENDENTLOADFLAG:0x800',
      join(root, 'launcher', 'setup.rs'), '-o', join(work, 'Ilson-Setup.exe'),
    ], work, 'rustc', env)
    mkdirSync(dirname(output), { recursive: true })
    copyFileSync(join(work, 'Ilson-Setup.exe'), output, constants.COPYFILE_EXCL)
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  }
  return output
}

// node manager/build-setup.mjs <stage> <output>
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [stage, output] = process.argv.slice(2)
  if (!stage || !output) {
    console.error('usage: node manager/build-setup.mjs <stage> <output Ilson-Setup.exe>')
    process.exit(2)
  }
  console.log(buildSetup(stage, output))
}

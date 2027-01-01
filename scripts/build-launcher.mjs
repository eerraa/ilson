// Two subsystem variants of the same job launcher. Needs rustc on PATH; no crates.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = join(root, 'bin');
mkdirSync(bin, { recursive: true });
function build(name, flags) {
  const launcher = join(bin, name + '.exe');
  const temp = join(bin, 'launcher-build-' + process.pid);
  const result = spawnSync(
    'rustc',
    // No dependency on the Visual C++ redistributable, which a new Windows lacks.
    ['-O', '-C', 'target-feature=+crt-static', '--remap-path-prefix', root + '=/ilson', ...flags, join(root, 'launcher', 'launcher.rs'), '-o', temp + '.exe'],
    { stdio: 'inherit' },
  );
  if (result.error) {
    console.error(`rustc could not be started: ${result.error.message}`);
    process.exit(1);
  }
  rmSync(temp + '.pdb', { force: true });
  if (result.status !== 0) process.exit(result.status ?? 1);
  try {
    renameSync(temp + '.exe', launcher);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    // A running Windows image can be renamed but cannot be overwritten.
    const old = join(bin, name + '-old-' + Date.now() + '.exe');
    renameSync(launcher, old);
    try {
      renameSync(temp + '.exe', launcher);
    } catch (error) {
      renameSync(old, launcher);
      throw error;
    }
  }
}

// Startup Apps may display the executable description instead of the Run value.
function logonResource() {
  const sdk = join(process.env['ProgramFiles(x86)'] ?? process.env.ProgramFiles, 'Windows Kits/10/bin');
  const arch = process.arch === 'ia32' ? 'x86' : process.arch;
  const rc = existsSync(sdk) && readdirSync(sdk).sort().reverse()
    .map(version => join(sdk, version, arch, 'rc.exe')).find(existsSync);
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const temp = join(bin, 'logon-version-' + process.pid);
  const template = readFileSync(join(root, 'launcher/logon.rc.in'), 'utf8');
  writeFileSync(temp + '.rc', template.replaceAll('@version@', version).replaceAll('@numbers@', version.replaceAll('.', ',')));
  try {
    const result = spawnSync(rc || 'rc.exe', ['/nologo', '/fo', temp + '.res', temp + '.rc'], {stdio: 'inherit'});
    if (result.error?.code === 'ENOENT') {
      console.warn('Windows SDK rc.exe unavailable. Building logon.exe without the Startup Apps display name.');
      return [];
    }
    if (result.status !== 0) throw new Error('Failed to build logon.exe version information');
    return ['-C', 'link-arg=' + temp + '.res'];
  } finally { rmSync(temp + '.rc', { force: true }); }
}

build('launcher', []);
try {
  build('logon', ['--cfg', 'logon', ...logonResource()]);
} finally { rmSync(join(bin, 'logon-version-' + process.pid + '.res'), { force: true }); }

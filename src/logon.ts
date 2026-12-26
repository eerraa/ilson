import { execFileSync } from 'node:child_process'
import { lstatSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hash, home } from './state.ts'

export function backgroundCommand(installation: string) {
  const root = resolve(installation)
  return { target: join(root, 'bin/logon.exe'), root,
    args: ['--', process.execPath, join(root, 'src/supervisor.ts'), home()] }
}

function powershell(script: string, env: Record<string, string>) {
  const shell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + script],
    { windowsHide: true, encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env } }).trim()
}

// Keep the user's Startup Apps choice read-only. Private test directories always
// select a separate, non-startup key for both the command and approval fixtures.
const registry = String.raw`
$user = [Microsoft.Win32.Registry]::CurrentUser
$name = 'Ilson Server'
$test = $env:ILSON_TEST_KEY
$folder = if ($test) { $env:ILSON_TEST_FOLDER } else { [Environment]::GetFolderPath('Startup') }
$base = 'Software\Microsoft\Windows\CurrentVersion'
$path = if ($test) { $test } else { "$base\Run" }
function Approval($kind, $entry) {
  $subkey = if ($test) { $test } else { "$base\Explorer\StartupApproved\$kind" }
  $key = $user.OpenSubKey($subkey)
  if (!$key) { return $null }
  try {
    if ($test) { $entry = "Approval-$kind" }
    $value = $key.GetValue($entry, $null, 'DoNotExpandEnvironmentNames')
    if ($null -eq $value) { return $null }
    if ($value -is [byte[]] -and $value.Length) { return [int]$value[0] }
    return -1
  } finally { $key.Close() }
}
function Owner($key) {
  if (!$key -or $key.GetValueNames() -notcontains $name) { return 'none' }
  if ($key.GetValueKind($name) -eq 'String' -and
      $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames') -ceq $env:ILSON_COMMAND) { return 'ours' }
  return 'other'
}
$key = if ($env:ILSON_ACTION -eq 'on') { $user.CreateSubKey($path) }
       else { $user.OpenSubKey($path, $env:ILSON_ACTION -eq 'off') }
try {
  $owner = Owner $key
  $created = $false
  if ($env:ILSON_ACTION -eq 'on' -and $owner -eq 'none') {
    $key.SetValue($name, $env:ILSON_COMMAND, 'String')
    $created = $true
  }
  if ($env:ILSON_ACTION -eq 'off' -and $owner -eq 'ours') { $key.DeleteValue($name) }
  $owner = Owner $key
  $empty = $test -and $key -and !$key.ValueCount -and !$key.SubKeyCount
} finally { if ($key) { $key.Close() } }
if ($empty -and $env:ILSON_ACTION -eq 'off') { $user.DeleteSubKey($test, $false) }
[pscustomobject]@{ owner=$owner; created=$created; folder=$folder; run=Approval Run $name; link=Approval StartupFolder 'ilson.lnk' } | ConvertTo-Json -Compress
`

function quote(value: string) {
  return '"' + value.replace(/\\+$/, '$&$&') + '"'
}

export function logon(action: string, installation: string, directory?: string) {
  if (!directory && process.env.NODE_TEST_CONTEXT) throw new Error('Tests require a private Startup directory')
  const { target, root, args } = backgroundCommand(installation)
  const argumentsLine = args.map(quote).join(' ')
  const command = quote(target) + ' ' + argumentsLine
  function access(change = 'status') {
    return JSON.parse(powershell(registry, {
      ILSON_ACTION: change, ILSON_COMMAND: command, ILSON_TEST_FOLDER: directory ?? '',
      ILSON_TEST_KEY: directory ? 'Software\\IlsonStartupTests-' + hash(resolve(directory)) : '',
    })) as { owner: 'none' | 'ours' | 'other', created: boolean, folder: string, run: number | null, link: number | null }
  }
  let state = access()
  if (!state.folder) throw new Error('Windows Startup folder unavailable')
  const link = join(state.folder, 'ilson.lnk')
  const identity = 'ilson ' + hash(JSON.stringify([root, home()]))
  function legacy() {
    const file = lstatSync(link, { throwIfNoEntry: false })
    if (!file) return 'none'
    if (file.isFile()) {
      try {
        const stored = JSON.parse(powershell(
          '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:ILSON_LINK); ' +
          '[pscustomobject]@{target=$s.TargetPath;root=$s.WorkingDirectory;args=$s.Arguments;owner=$s.Description} | ConvertTo-Json -Compress',
          { ILSON_LINK: link })) as {target: string, root: string, args: string, owner: string}
        if (stored.owner === identity && stored.target === target && stored.root === root) {
          if (stored.args === argumentsLine) return 'ours'
          // A Node upgrade can leave the shortcut pointing at an old executable.
          if (stored.args.replace(/^"--" "[^"]+" /, () => '"--" ' + quote(process.execPath) + ' ') === argumentsLine) return 'stale'
        }
      } catch { /* An unreadable shortcut is never ours to overwrite. */ }
    }
    return 'other'
  }
  let shortcut = legacy()
  const conflict = state.owner === 'other' || shortcut === 'other'
  if (conflict && action !== 'status') throw new Error('Unrelated Ilson Server entry or ilson.lnk. Check the installation and home.')
  const blocked = (byte: number | null) => byte === 3 || byte === 7
  const unknown = (byte: number | null) => byte !== null && !blocked(byte) && byte !== 2 && byte !== 6
  const missing = [target, process.execPath, args[2]!].find(path => !statSync(path, { throwIfNoEntry: false })?.isFile())
  if (action === 'on') {
    if (missing) throw new Error('Missing launcher, Node or supervisor. Repair the installation first.')
    if (command.length > 260) throw new Error('Windows Run command exceeds 260 characters. Use shorter installation and home paths.')
    if (shortcut !== 'none' && (blocked(state.link) || unknown(state.link) || blocked(state.run) || unknown(state.run))) {
      throw new Error('Check Windows Settings > Apps > Startup before migrating the shortcut.')
    }
    state = access('on')
    if (state.owner !== 'ours') throw new Error('Could not verify Ilson Server startup command')
  }
  if (action === 'on' || action === 'off') {
    if (shortcut !== 'none') {
      try {
        const current = legacy()
        if (current !== 'none') {
          if (current !== shortcut) throw new Error('Startup shortcut changed')
          unlinkSync(link)
        }
      } catch (error) {
        // Preserve a pre-existing Run entry. Roll back only the one just written,
        // checking its exact command again before removal.
        if (state.created && access('off').owner !== 'none') throw new Error('Verify the startup registration after migration failure')
        throw error
      }
      shortcut = 'none'
    }
    if (action === 'off') {
      state = access('off')
      if (state.owner !== 'none') throw new Error('Could not remove Ilson Server startup command')
    }
  }
  const source = state.owner === 'ours' ? 'run' : shortcut === 'ours' || shortcut === 'stale' ? 'shortcut' : 'none'
  const registered = source !== 'none'
  const approval = source === 'run' ? state.run : source === 'shortcut' ? state.link : null
  const disabledByWindows = blocked(approval)
  let warning
  if (conflict) warning = 'Unrelated Ilson Server entry or ilson.lnk. Check the installation and home.'
  else if (disabledByWindows || unknown(approval)) warning = 'Check Windows Settings > Apps > Startup.'
  else if (registered && missing) warning = 'Missing launcher, Node or supervisor. Repair the installation.'
  else if (shortcut === 'stale') warning = 'Stale Node path. Rerun logon on.'
  else if (source === 'run' && shortcut === 'ours') warning = 'Duplicate registration. Rerun logon on.'
  return { enabled: registered && !warning, command, registered, disabledByWindows, conflict, source, warning }
}

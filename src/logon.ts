import { execFileSync } from 'node:child_process'
import { rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hash, home } from './state.ts'
import { StartupError } from './core/owner-error.ts'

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
$base = 'Software\Microsoft\Windows\CurrentVersion'
$path = if ($test) { $test } else { "$base\Run" }
function Approval {
  $subkey = if ($test) { $test } else { "$base\Explorer\StartupApproved\Run" }
  $key = $user.OpenSubKey($subkey)
  if (!$key) { return $null }
  try {
    $value = $key.GetValue($(if ($test) { 'Approval' } else { $name }), $null, 'DoNotExpandEnvironmentNames')
    if ($null -eq $value) { return $null }
    if ($value -is [byte[]] -and $value.Length) { return [int]$value[0] }
    return -1
  } finally { $key.Close() }
}
function Text($key) {
  if ($key -and $key.GetValueNames() -contains $name -and $key.GetValueKind($name) -eq 'String') {
    $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
  }
}
function Owner($key) {
  if (!$key -or $key.GetValueNames() -notcontains $name) { return 'none' }
  $text = Text $key
  if ($text -and $text -ceq $env:ILSON_COMMAND) { return 'ours' }
  if ($text -and $text -ceq $env:ILSON_STALE) { return 'stale' }
  return 'other'
}
$key = if ($env:ILSON_ACTION -eq 'on') { $user.CreateSubKey($path) }
       else { $user.OpenSubKey($path, $env:ILSON_ACTION -eq 'off') }
try {
  $owner = Owner $key
  if ($env:ILSON_ACTION -eq 'on' -and $owner -in 'none', 'stale') { $key.SetValue($name, $env:ILSON_COMMAND, 'String') }
  if ($env:ILSON_ACTION -eq 'off' -and $owner -in 'ours', 'stale') { $key.DeleteValue($name) }
  $owner = Owner $key
  $text = Text $key
  $empty = $test -and $key -and !$key.ValueCount -and !$key.SubKeyCount
} finally { if ($key) { $key.Close() } }
if ($empty -and $env:ILSON_ACTION -eq 'off') { $user.DeleteSubKey($test, $false) }
[pscustomobject]@{ owner=$owner; text=$text; approval=Approval } | ConvertTo-Json -Compress
`

function quote(value: string) {
  return '"' + value.replace(/\\+$/, '$&$&') + '"'
}

// Ours all the same: a start of this installation with another Node, or one that starts nothing any more since Ilson or
// Node was moved. A file that cannot be looked at counts as there.
function outdated(text: string, ours: string[]) {
  const parts = text.match(/"[^"]*"/g) ?? []
  if (parts.length !== ours.length || parts.join(' ') !== text || parts[1] !== ours[1]) return false
  if (ours.every((part, i) => i === 2 || part === parts[i])) return true
  const [exe, , node, supervisor] = parts.map(part => part.slice(1, -1))
  if (!/\\bin\\logon\.exe$/i.test(exe!) || !/\\src\\supervisor\.ts$/i.test(supervisor!)) return false
  return [exe!, node!, supervisor!].some(path => { try { return !statSync(path, { throwIfNoEntry: false }) } catch { return false } })
}

export function logon(action: string, installation: string, directory?: string) {
  if (!directory && process.env.NODE_TEST_CONTEXT) throw new Error('Tests require a private Startup directory')
  const { target, args } = backgroundCommand(installation)
  const ours = [target, ...args].map(quote), command = ours.join(' ')
  const access = (change = 'status', stale = '') => JSON.parse(powershell(registry, {
    ILSON_ACTION: change, ILSON_COMMAND: command, ILSON_STALE: stale,
    ILSON_TEST_KEY: directory ? 'Software\\IlsonStartupTests-' + hash(resolve(directory)) : '',
  })) as { owner: 'none' | 'ours' | 'stale' | 'other', text: string | null, approval: number | null }
  let state = access()
  if (state.owner === 'other' && state.text && outdated(state.text, ours)) state.owner = 'stale'
  const conflict = state.owner === 'other'
  if (conflict && action !== 'status') throw new StartupError('logon_conflict')
  const missing = [target, process.execPath, args[2]!].find(path => !statSync(path, { throwIfNoEntry: false })?.isFile())
  if (action === 'on') {
    if (missing) throw new StartupError('logon_incomplete')
    if (command.length > 260) throw new StartupError('logon_too_long')
  }
  if (action !== 'status') {
    state = access(action, state.owner === 'stale' ? state.text! : '')
    if (state.owner !== (action === 'on' ? 'ours' : 'none')) throw new Error('Could not verify Ilson Server startup command')
  }
  // A downloaded ZIP leaves its mark on this file too, and Windows would then ask at every sign-in instead of starting it.
  // Looking at the state as well covers the files of a later version.
  if (state.owner === 'ours') try { rmSync(target + ':Zone.Identifier', { force: true }) } catch { /* Windows asks. */ }
  const registered = state.owner !== 'none' && !conflict, approval = registered ? state.approval : null
  const disabledByWindows = approval === 3 || approval === 7
  let warning
  if (conflict) warning = 'Unrelated Ilson Server entry. Check the installation and home.'
  else if (disabledByWindows || approval !== null && approval !== 2 && approval !== 6) warning = 'Check Windows Settings > Apps > Startup.'
  else if (state.owner === 'stale') warning = 'Registered for another place of Ilson or Node. Turn it on again.'
  else if (registered && missing) warning = 'Missing launcher, Node or supervisor. Repair the installation.'
  return { enabled: registered && !warning, command, registered, disabledByWindows, conflict, warning }
}

// Ilson and Madang hand a new connection over to each other's window. Neither guesses a folder: each looks for the
// other's running program first, then for the place it recorded, and checks both before starting anything.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'
import { homePath, replaceHomeFile } from './home.ts'

export const connectName = /^[A-Za-z0-9_-]{1,40}$/

// Where this installation is, for Madang (LINK: Ilson.exe --connect <name>). A source tree has no Ilson.exe to record,
// and a data folder that is not set up yet is not created for it.
export function recordApp(folder = resolve(import.meta.dirname, '..')) {
  const home = homePath(), file = join(home, 'app.json'), text = JSON.stringify({ folder }) + '\n'
  if (!existsSync(join(folder, 'Ilson.exe')) || !existsSync(home)) return
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return
    writeFileSync(temporary, text, { flag:'wx', mode:0o600 })
    replaceHomeFile(temporary, file)
  } catch { /* Only the button in Madang depends on it. */ } finally { rmSync(temporary, { force:true }) }
}

// Fixed text without input: Madang.exe of this Windows session, and the command its installation registered for
// madang:// links.
const places = `$session = (Get-Process -Id $PID).SessionId
$running = @(Get-Process -Name Madang -ErrorAction SilentlyContinue |
  Where-Object { $_.SessionId -eq $session -and $_.Path } | Select-Object -ExpandProperty Path -Unique)
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Classes\\madang\\shell\\open\\command')
$link = if ($key) { [string]$key.GetValue('', '', 'DoNotExpandEnvironmentNames'); $key.Close() } else { '' }
ConvertTo-Json -Compress @{ running = $running; link = $link }`
export type Places = { running: string[], link: string }
async function readPlaces(): Promise<Places> {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('Tests require a private Madang')
  const shell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + places],
    { windowsHide:true, encoding:'utf8', timeout:10_000 })
  return JSON.parse(stdout)
}

function madangFolder(program: string) {
  if (!/^[A-Za-z]:\\[^"]+\\Madang\.exe$/i.test(program)) return
  const folder = win32.dirname(program), manifest = join(folder, 'package.json')
  try {
    if (!lstatSync(program).isFile() || !lstatSync(manifest).isFile()) return
    return JSON.parse(readFileSync(manifest, 'utf8')).name === 'madang' ? folder : undefined
  } catch { return }
}

export async function findMadang(read = readPlaces) {
  let found
  try { found = await read() } catch { return }
  const registered = /^"([^"]+)" --settings "%1"$/.exec(found.link)?.[1]
  // Two different programs running side by side do not say which one is meant.
  const programs = found.running.length === 1 ? [found.running[0]!, registered] : found.running.length ? [] : [registered]
  for (const program of programs) {
    const folder = program && madangFolder(program)
    if (folder) return folder
  }
}

// Its settings, or with a name its window for a new connection. No shell and fixed arguments. Whether the owner allows anything is decided there.
export async function openMadang(name: string | undefined, find = () => findMadang(), start = spawn) {
  const folder = await find()
  if (!folder) return false
  const child = start(join(folder, 'Madang.exe'), name === undefined ? [] : ['--connect', ...(connectName.test(name) ? [name] : [])],
    { cwd:folder, detached:true, windowsHide:true, stdio:'ignore', shell:false })
  return new Promise<boolean>(done => {
    child.once('error', () => done(false)).once('spawn', () => { child.unref(); done(true) })
  })
}

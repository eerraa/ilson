// The native dialog itself is not opened here. These tests check the fixed command and the process handling
// with Node stand-ins for PowerShell.
import assert from 'node:assert/strict'
import test from 'node:test'
import { folderDialogType, pickPath, pickerCommand, pickerScript, runPicker } from '../src/owner-picker.ts'

const node = (code: string) => ({ file: process.execPath, args: ['-e', code] })
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')

test('the picker command is fixed per kind and takes nothing else', () => {
  for (const kind of ['folder', 'program', 'manifest']) {
    const { file, args } = pickerCommand(kind)
    assert.match(file, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i)
    assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NoLogo', '-STA', '-NonInteractive', '-EncodedCommand'])
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    assert.equal(script, pickerScript(kind as 'folder'))
    // A topmost owner with a taskbar button keeps the dialog from opening unseen behind the browser.
    assert.match(script, /\$o\.TopMost=\$true/)
    assert.match(script, /\$o\.ShowInTaskbar=\$true/)
    assert.match(script, /\$d\.ShowDialog\(\$o\)/)
    assert.match(script, /\$d\.Title=\$t/)
    // The dialog is built before the owner appears, so the folder type compiles without an empty taskbar button.
    assert.ok(script.indexOf('$d=New-Object') < script.indexOf('$o.Show()'))
  }
  assert.match(pickerScript('program'), /'Program \(\*\.exe\)\|\*\.exe'/)
  assert.match(pickerScript('manifest'), /'JSON \(\*\.json\)\|\*\.json'/)
  assert.match(pickerScript('folder'), /'일손: 폴더 선택'/)
})

test('the folder picker is the Explorer dialog with an address bar, not the old tree', () => {
  const script = pickerScript('folder')
  assert.doesNotMatch(script, /FolderBrowserDialog/)
  assert.ok(script.includes(`$s=@'\n${folderDialogType}\n'@\n`))
  assert.match(script, /Add-Type -TypeDefinition \$s -ReferencedAssemblies/)
  assert.match(script, /\$d=New-Object IlsonFolderDialog; \$d\.Title=\$t; \$p='SelectedPath'/)
  // CLSID_FileOpenDialog, IFileDialog, folder mode, file system paths only, and a cancelled Show is not an error.
  assert.match(folderDialogType, /DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7/)
  assert.match(folderDialogType, /42F85136-DB7E-439C-85F1-E4075D135FC8/)
  assert.match(folderDialogType, /FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40/)
  assert.match(folderDialogType, /options \| FOS_NOCHANGEDIR \| FOS_PICKFOLDERS \| FOS_FORCEFILESYSTEM \| FOS_PATHMUSTEXIST/)
  assert.match(folderDialogType, /SIGDN_FILESYSPATH = 0x80058000/)
  assert.match(folderDialogType, /if \(hr == ERROR_CANCELLED\) return DialogResult\.Cancel;/)
  // The single-quoted here-string ends only at its own closing line.
  assert.doesNotMatch(folderDialogType, /^'@/m)
  for (const kind of ['program', 'manifest'] as const) {
    assert.match(pickerScript(kind), /New-Object Windows\.Forms\.OpenFileDialog/)
    assert.doesNotMatch(pickerScript(kind), /IlsonFolderDialog/)
  }
})

test('unknown kinds are refused before any process starts', async () => {
  for (const kind of ['', 'Folder', 'folder;calc', 'C:\\Windows', 'program\n']) {
    await assert.rejects(pickPath(kind, AbortSignal.abort()))
    assert.throws(() => pickerCommand(kind))
  }
})

test('a chosen path is decoded, cancel is null and anything else fails', async () => {
  const signal = new AbortController().signal
  const chosen = 'C:\\Users\\오너\\My Tools\\tool.exe'
  assert.deepEqual(await runPicker(node(`process.stdout.write(${JSON.stringify(b64(chosen))})`), signal), { path: chosen })
  assert.deepEqual(await runPicker(node(''), signal), { path: null })
  for (const bad of [b64('\\\\server\\share'), b64('relative\\x'), b64('C:\\a\nb'), 'C:\\plain'])
    await assert.rejects(runPicker(node(`process.stdout.write(${JSON.stringify(bad)})`), signal), /Expected local path/)
  await assert.rejects(runPicker(node('process.exit(3)'), signal))
})

test('closing the session or the timeout ends the picker process promptly', async () => {
  const hang = node('setInterval(() => {}, 1000)')
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(), 300)
  await assert.rejects(runPicker(hang, controller.signal), { name: 'AbortError' })
  assert.ok(Date.now() - started < 5000)
  const timed = Date.now()
  await assert.rejects(runPicker(hang, new AbortController().signal, 300), (error: NodeJS.ErrnoException & { killed?: boolean }) => error.killed === true)
  assert.ok(Date.now() - timed < 5000)
})

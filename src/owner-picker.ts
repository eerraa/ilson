// Native Windows path pickers for the local owner session. The page chooses only the kind; no path,
// filter, title or command text from the client reaches PowerShell. Picking fills a box in the page and
// grants nothing: the regular server-side checks still run when the owner previews and applies a change.
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { z } from 'zod'

export const pickKind = z.enum(['folder', 'program', 'manifest'])
export const pickTimeoutMs = 5 * 60_000

// Windows PowerShell runs on .NET Framework, whose FolderBrowserDialog is the old tree view with no address
// bar. This type opens the Explorer-style common item dialog (IFileOpenDialog) in folder mode instead, with
// the same members the script uses on the WinForms dialogs. FORCEFILESYSTEM refuses virtual locations such as
// "This PC"; the path check in runPicker still decides what counts as a local path. The source is fixed text.
export const folderDialogType = `using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public sealed class IlsonFolderDialog : IDisposable {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] class FileOpenDialog {}
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr bc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }
  [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, IntPtr specs);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
  }
  const uint FOS_NOCHANGEDIR = 0x8, FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
  const int ERROR_CANCELLED = unchecked((int)0x800704C7);
  const uint SIGDN_FILESYSPATH = 0x80058000;
  public string Title { get; set; }
  public string SelectedPath { get; private set; }
  public DialogResult ShowDialog(IWin32Window owner) {
    SelectedPath = "";
    IFileDialog dialog = (IFileDialog)new FileOpenDialog();
    try {
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | FOS_NOCHANGEDIR | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
      if (!String.IsNullOrEmpty(Title)) dialog.SetTitle(Title);
      int hr = dialog.Show(owner == null ? IntPtr.Zero : owner.Handle);
      if (hr == ERROR_CANCELLED) return DialogResult.Cancel;
      Marshal.ThrowExceptionForHR(hr);
      IShellItem item;
      dialog.GetResult(out item);
      try { string path; item.GetDisplayName(SIGDN_FILESYSPATH, out path); SelectedPath = path; }
      finally { Marshal.ReleaseComObject(item); }
      return DialogResult.OK;
    } finally { Marshal.ReleaseComObject(dialog); }
  }
  public void Dispose() {}
}`

// ShowDialog() without an owner parks the dialog under a hidden WinForms window: no taskbar button, not
// topmost, and a background process cannot take the foreground, so the dialog opened behind the browser
// with nothing to find it by. A transparent topmost owner named "Ilson" gives it a taskbar button and keeps
// it above the browser. Show/Hide/Show spends the SW_HIDE start flag from windowsHide on the owner, if
// Windows applies it. The file dialog starts at the owner's corner and Windows keeps it inside the work area.
// The dialog is set up before the owner appears, so compiling the folder type shows no empty taskbar button.
export function pickerScript(kind: z.infer<typeof pickKind>) {
  const text = {
    folder: ['일손: 폴더 선택', 'Ilson: Choose a folder'],
    program: ['일손: 프로그램(.exe) 선택', 'Ilson: Choose a program (.exe)'],
    manifest: ['일손: 매니페스트(.json) 선택', 'Ilson: Choose a manifest (.json)'],
  }[kind]
  const dialog = kind === 'folder'
    ? [`$s=@'\n${folderDialogType}\n'@`,
       'Add-Type -TypeDefinition $s -ReferencedAssemblies ([Windows.Forms.Form].Assembly.Location)',
       "$d=New-Object IlsonFolderDialog; $d.Title=$t; $p='SelectedPath'"].join('\n')
    : "$d=New-Object Windows.Forms.OpenFileDialog; $d.Title=$t; $d.CheckFileExists=$true; $d.Multiselect=$false; $p='FileName'; " +
      "$d.Filter=" + (kind === 'program' ? "'Program (*.exe)|*.exe'" : "'JSON (*.json)|*.json'")
  return [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    '[Windows.Forms.Application]::EnableVisualStyles()',
    `$t=if ([Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName -eq 'ko') { '${text[0]}' } else { '${text[1]}' }`,
    dialog,
    "$o=New-Object Windows.Forms.Form; $o.Text='Ilson'; $o.FormBorderStyle='None'; $o.ShowInTaskbar=$true; $o.TopMost=$true",
    "$o.StartPosition='Manual'; $o.Opacity=0; $o.MinimumSize=New-Object Drawing.Size(1,1)",
    '$a=[Windows.Forms.Screen]::FromPoint([Windows.Forms.Cursor]::Position).WorkingArea',
    '$o.Bounds=New-Object Drawing.Rectangle([int]($a.X+$a.Width/5),[int]($a.Y+$a.Height/8),1,1)',
    '$o.Show(); $o.Hide(); $o.Show(); $o.Activate()',
    // Base64 keeps the output ASCII, so no console code page or BOM can change the path.
    'try { if ($d.ShowDialog($o) -eq [Windows.Forms.DialogResult]::OK) { ' +
      '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.$p))) } } ' +
      'finally { $d.Dispose(); $o.Dispose() }',
  ].join('\n')
}

export function pickerCommand(kind: string) {
  const script = pickerScript(pickKind.parse(kind))
  return {
    file: join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    args: ['-NoProfile', '-NoLogo', '-STA', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  }
}

// Runs one picker process. Aborting the signal (the session closed) or the timeout ends the process and
// with it the dialog; either rejects. Cancelling the dialog resolves to null.
export function runPicker({ file, args }: { file: string, args: string[] },
                          signal: AbortSignal, timeout = pickTimeoutMs) {
  return new Promise<{ path: string | null }>((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true, timeout, signal, encoding: 'utf8', maxBuffer: 64 * 1024,
      env: { ...process.env, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false' },
    }, (error, stdout) => {
      if (error) return reject(error)
      const out = stdout.trim()
      if (!out) return resolve({ path: null })
      const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(out) ? Buffer.from(out, 'base64').toString('utf8') : ''
      // A whole drive comes back as D:\. A bare D: would mean that drive's current folder, so spell the root.
      const path = /^[a-z]:$/i.test(decoded) ? decoded + '\\' : decoded
      if (!/^[a-z]:[\\/][^:\x00-\x1f]*$/i.test(path)) return reject(new Error('Expected local path'))
      resolve({ path })
    })
  })
}

export async function pickPath(kind: string, signal: AbortSignal) {
  return runPicker(pickerCommand(kind), signal)
}

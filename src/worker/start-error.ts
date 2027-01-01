import { open } from 'node:fs/promises'
import { delimiter, isAbsolute, resolve } from 'node:path'
import type { Args } from './protocol.ts'

const endings = ['.exe', '.com', '.bat', '.cmd']

// What stands at a path, as far as starting it goes. A file this account may not read can still be a program.
// Only a file is read: a pipe or a device may never answer. By its path alone a pipe looks like a file.
async function content(path: string) {
  try {
    const file = await open(path)
    try {
      const there = await file.stat()
      if (!there.isFile()) return there.isDirectory() ? 'folder' : 'other'
      const { buffer } = await file.read(Buffer.alloc(2), 0, 2, 0)
      return buffer.toString('latin1') === 'MZ' || /\.(bat|cmd)$/i.test(path) ? 'program' : 'other'
    } finally { await file.close() }
  } catch (e) {
    return ['EACCES', 'EPERM', 'EBUSY'].includes((e as NodeJS.ErrnoException).code!) ? 'program' : undefined
  }
}

// Why a program did not start, in one line. The launcher only says that it did not, and a second try could start it.
export async function startError(args: Args<'pc_exec'>, plan: { program: string, named: boolean }, cwd: string, env: NodeJS.ProcessEnv) {
  const { program } = plan
  const given = 'program' in args ? args.program : args.shell
  // The path of an approved program and of a shell is the owner's. Only the name is shown.
  const own = 'program' in args && !plan.named
  const shown = (end = '') => own ? given + end : 'The file of ' + given
  const bare = !/[\\/:]/.test(program)
  const path = Object.keys(env).find(key => key.toUpperCase() === 'PATH')
  const folders = bare ? (path && env[path] || '').replaceAll('"', '').split(delimiter).filter(Boolean) : ['.']
  const look = async (folders: string[], ends: string[], starts = false) => {
    for (const folder of folders) for (const end of ends) {
      const what = await content(resolve(cwd, folder, program + end))
      if (what && (!starts || what === 'program')) return { end, what }
    }
  }
  // As the launcher looks: a name without an ending gets .exe, a path only if such a file is there.
  const found = await look(folders, /\.exe$/i.test(program) || bare && program.includes('.') ? [''] : bare ? ['.exe'] : ['.exe', ''])
  if (found?.what === 'program') {
    return own && /\.(bat|cmd)$/i.test(program) && args.args.some(arg => /[\r\n]/.test(arg))
      ? 'An argument of a .bat or .cmd file cannot contain a line break.'
      : shown(found.end) + ' is there, but Windows refused to start it. ' +
        'It may need administrator rights or be in use, blocked, damaged or made for another processor.'
  }
  const why = shown(found?.end) + (found ? found.what === 'folder' ? ' is a folder.' : ' is not a Windows program.'
    : bare ? ' is not on PATH.' : isAbsolute(program) ? ' does not exist.' : ' does not exist in the working folder.')
  if (!own) return why
  // cmd and PowerShell find npm.cmd as npm. Windows itself does not.
  const other = await look(folders, endings, true)
  if (other) return `${why} Start ${shown(other.end)} instead.`
  const here = bare && await look(['.'], ['', ...endings], true)
  return why + (here ? ` It is in the working folder: start it as .\\${shown(here.end)}` : '')
}

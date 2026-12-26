import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildWebLauncher } from './build-web.mjs'
import { serverDocs } from '../scripts/doc-links.mjs'

// The manager guides sit in manager/ in the source tree and at the installation root as MANAGER*.md.
// Rewrite only Markdown link targets so the language links and any root document links still resolve there.
export const managerDocs = [['README.md', 'MANAGER.md'], ['README.ko.md', 'MANAGER.ko.md']]
export function installedManagerDoc(text) {
  const names = new Map(managerDocs)
  return text.replace(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g, (link, path, anchor = '') => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return link
    const target = names.get(path) ?? (path.startsWith('../') && serverDocs.flat().includes(path.slice(3)) ? path.slice(3) : null)
    if (target == null) throw new Error('Unexpected link in the manager guide: ' + path)
    return '](' + target + anchor + ')'
  })
}

// Called only inside the server installer's new, unpublished staging directory.
export function installManager(stage) {
  installWeb(stage)
  for (const [source, target] of managerDocs) {
    const text = installedManagerDoc(readFileSync(join(import.meta.dirname, source), 'utf8'))
    writeFileSync(join(stage, target), text, { flag: 'wx' })
  }
}

function installWeb(stage) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.version !== 'v24.18.0')
    throw new Error('The bundled runtime and license require Windows x64 Node.js 24.18.0')
  const web = join(import.meta.dirname, 'web')
  const target = join(stage, 'manager/web')
  mkdirSync(target, { recursive: true })
  for (const file of readdirSync(web, { withFileTypes: true })) {
    if (!file.isFile() || !/^[a-z0-9_-]+\.(?:html|js|css|svg)$/i.test(file.name))
      throw new Error('Unexpected web asset')
    copyFileSync(join(web, file.name), join(target, file.name), constants.COPYFILE_EXCL)
  }
  copyFileSync(process.execPath, join(stage, 'node.exe'), constants.COPYFILE_EXCL)
  copyFileSync(join(import.meta.dirname, 'LICENSE.node'), join(stage, 'LICENSE.node'), constants.COPYFILE_EXCL)
  buildWebLauncher(stage)
  execFileSync(join(stage, 'Ilson.exe'), ['--check'], { cwd: stage, windowsHide: true })
}

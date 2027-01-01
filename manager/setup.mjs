// Standalone setup backend, extracted next to the bundled Node and payload.
// No npm, server startup, network, credential, grant, user home or registry actions.
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { gunzipSync } from 'node:zlib'

const marker = '.ilson-setup.json'
const sha = data => createHash('sha256').update(data).digest('hex')
const stat = path => lstatSync(path, { throwIfNoEntry:false })
const fail = code => { throw Object.assign(new Error('Setup stopped'), { exit:code }) }
const version = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/
function checkIndex(index) {
  if (index?.name !== 'ilson' || index.format !== 1 || !version.test(index.version) ||
      !Array.isArray(index.files) || index.files.length > 100000) fail(22)
  const paths = new Set()
  for (const { path, size, hash } of index.files) {
    if (typeof path !== 'string' || /[\\<>:"|?*\x00-\x1f]/.test(path) ||
        path.split('/').some(n => !n || /[. ]$/.test(n) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) ||
        !Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(hash) ||
        paths.has(path.toLowerCase()) || path.toLowerCase() === marker) fail(22)
    paths.add(path.toLowerCase())
  }
  for (const path of ['ilson.exe','node.exe','package.json','src/web-manager.ts','manager/web/index.html'])
    if (!paths.has(path)) fail(22)
  return index
}

function payload() {
  const data = gunzipSync(readFileSync(join(import.meta.dirname, 'payload.gz')), { maxOutputLength:1024**3 })
  const end = data.indexOf(10)
  if (end < 0 || end > 32*1024**2) fail(22)
  const header = data.subarray(0,end)
  const index = checkIndex(JSON.parse(header))
  let offset = end + 1
  const files = []
  for (const { path,size,hash } of index.files) {
    const node = path === 'node.exe'
    const bytes = node ? readFileSync(process.execPath) : data.subarray(offset, offset + size)
    if (bytes.length !== size || sha(bytes) !== hash) fail(22)
    if (path === 'package.json') {
      const meta = JSON.parse(bytes)
      if (meta.name !== index.name || meta.version !== index.version) fail(22)
    }
    if (!node) offset += size
    files.push({ path, bytes:node ? null : bytes })
  }
  if (offset !== data.length) fail(22)
  return { index, header, files }
}

function location(raw) {
  if (!raw || !/^[a-z]:[\\/]/i.test(raw) || raw.slice(2).includes(':') ||
      raw.slice(3).split(/[\\/]/).some(n => !n || /[ .]$/.test(n))) fail(21)
  const target = resolve(raw)
  if (dirname(target) === target || !basename(target)) fail(21)
  for (let p = target; ; p = dirname(p)) {
    const s = stat(p)
    if (s && !s.isDirectory()) fail(21)
    if (p === dirname(p)) break
  }
  return target
}
function previous(target) {
  if (!stat(target)) return null
  const file = join(target,marker)
  if (!stat(file)?.isFile() || stat(file).nlink !== 1 || stat(file).size > 32*1024**2) fail(21)
  try { return checkIndex(JSON.parse(readFileSync(file,'utf8'))) }
  catch { fail(21) }
}
function compare(old,next) {
  if (!old) return 10
  const parts = next.version.split('.').map(Number)
  for (const [i,n] of old.version.split('.').map(Number).entries()) {
    if (n !== parts[i]) return n < parts[i] ? 12 : 13
  }
  return 11
}

// Never adopt a ZIP installation or remove untracked contents. Work only on
// regular files inventoried by an earlier setup in this exact directory.
function owned(target, old) {
  const names = new Set([marker, ...old.files.map(f => f.path)])
  const parents = new Set()
  for (const name of names) {
    for (let parent = win32.dirname(name); parent !== '.'; parent = win32.dirname(parent))
      parents.add(parent.replaceAll('\\','/'))
  }
  const files = [], dirs = []
  function scan(parent) {
    for (const n of readdirSync(join(target,parent))) {
      const name = parent + n
      const path = join(target,name)
      const s = stat(path)
      if (s?.isDirectory() && parents.has(name)) {
        scan(name + '/')
        dirs.push(name)
      } else if (s?.isFile() && s.nlink === 1 && names.has(name)) {
        if (/\.(exe|dll|node)$/i.test(name)) {
          try { closeSync(openSync(path, 'r+')) } catch { fail(20) }
        }
        files.push(name)
      } else fail(23)
    }
  }
  scan('')
  return { files, dirs }
}

function unpack(stage, archive) {
  for (const { path, bytes } of archive.files) {
    const file = join(stage,path)
    mkdirSync(dirname(file), { recursive:true })
    if (bytes) writeFileSync(file, bytes, { flag:'wx' })
    else copyFileSync(process.execPath, file, constants.COPYFILE_EXCL)
  }
  writeFileSync(join(stage,marker), archive.header, { flag:'wx' })
  execFileSync(join(stage,'Ilson.exe'), ['--check'], { cwd:stage, windowsHide:true, timeout:60000, stdio:'ignore' })
}

function change(action, target, archive) {
  const old = previous(target)
  const state = compare(old, archive.index)
  if (action === 'probe') return state
  if (!({ install:[10], update:[12], repair:[11], remove:[11,12] })[action]?.includes(state)) fail(21)
  const parent = dirname(target)
  const stage = action === 'remove' ? null : mkdtempSync(join(parent,'.ilson-new-'))
  const backup = join(parent,'.ilson-old-' + randomUUID())
  try {
    if (stage) unpack(stage, archive)
    const contents = old && owned(target,old)
    if (old) renameSync(target,backup)
    try {
      if (stage) renameSync(stage,target)
    } catch (err) {
      if (old && !stat(target)) renameSync(backup,target)
      throw err
    }
    if (contents) {
      // A late extra file is preserved, never recursively deleted.
      for (const name of contents.files) unlinkSync(join(backup,name))
      for (const name of contents.dirs) rmdirSync(join(backup,name))
      rmdirSync(backup)
    }
    return 0
  } finally {
    if (stage && stat(stage)) rmSync(stage,{ recursive:true, force:true, maxRetries:3 })
  }
}

function main([action,raw,...extra]) {
  if (extra.length) fail(21)
  const archive = payload()
  if (action === 'check') return 0
  const target = location(raw)
  if (action === 'probe') {
    try { return change(action,target,archive) } catch { return 14 }
  }
  if (action === 'install') mkdirSync(dirname(target),{ recursive:true })
  const lock = target + '.ilson-lock'
  try { mkdirSync(lock) } catch { fail(20) }
  try { return change(action,target,archive) } finally { rmdirSync(lock) }
}
try { process.exitCode = main(process.argv.slice(2)) }
catch (error) {
  process.exitCode = error.exit ?? (['EBUSY','EPERM','EACCES'].includes(error.code) ? 20 : 22)
}

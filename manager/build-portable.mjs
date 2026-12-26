// Package only a fresh, offline stage. Never archive an existing user installation.
import { execFileSync } from 'node:child_process'
import { checkRuntime } from '../scripts/runtime-files.mjs'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (process.argv.length !== 3 || process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Usage on Windows x64: node manager/build-portable.mjs <output-directory>')
const output = resolve(process.argv[2])
const name = 'Ilson-' + version + '-portable-windows-x64.zip'
const target = join(output,name)
const checksum = target + '.sha256'
if (existsSync(target) || existsSync(checksum)) throw new Error('Choose a fresh output directory')
const temp = join(root,'.tmp')
mkdirSync(temp,{recursive:true})
const work = mkdtempSync(join(temp,'portable-'))
try {
  const stage = join(work,'Ilson')
  const home = join(work,'unused-home')
  const opts = {cwd:work, windowsHide:true, stdio:'inherit', env:{...process.env,
    ILSON_HOME:home, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH:'false', DOTNET_GENERATE_ASPNET_CERTIFICATE:'false'}}
  execFileSync(process.execPath,[join(root,'install.mjs'),'--manager','--to',stage],opts)
  checkRuntime(stage)
  copyFileSync(join(import.meta.dirname,'PORTABLE.txt'),join(stage,'PORTABLE.txt'),constants.COPYFILE_EXCL)
  if (existsSync(home)) throw new Error('Unexpected user data during build')
  const archive = join(work,name)
  execFileSync(join(process.env.SystemRoot,'System32','tar.exe'),['-a','-cf',archive,'Ilson'],opts)
  const bytes = readFileSync(archive)
  if (bytes.readUInt32LE() !== 0x04034b50) throw new Error('Expected a ZIP archive')
  const digest = createHash('sha256').update(bytes).digest('hex')
  mkdirSync(output,{recursive:true})
  copyFileSync(archive,target,constants.COPYFILE_EXCL)
  writeFileSync(checksum,digest+'  '+name+'\n',{flag:'wx'})
  console.log(target,digest)
} finally {
  rmSync(work,{recursive:true, force:true, maxRetries:5})
}

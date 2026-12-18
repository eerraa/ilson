// Editable owner settings and the immutable copies granted to workers have
// different lifetimes. Only the local manager and setup CLI enter here.
import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { homePath } from './home.ts'
import { localSkills } from './local-skills.ts'
import { localMcp } from './local-mcp.ts'

const programDir = resolve(import.meta.dirname, '..')
const version = z.string().parse(JSON.parse(readFileSync(join(programDir, 'package.json'), 'utf8')).version)
const folder = z.union([
  z.strictObject({target:z.enum(['program','data'])}),
  z.strictObject({target:z.literal('skills'), name:z.string().min(1).max(256).optional()}),
])

async function openFolder(input:unknown) {
  const value = folder.parse(input)
  let path = value.target === 'program' ? programDir : homePath()
  if (value.target !== 'program') mkdirSync(path,{recursive:true})
  if (!lstatSync(path).isDirectory()) return {status:'unavailable'}
  if (value.target === 'skills') {
    path = join(path,'skills')
    if (!value.name) mkdirSync(path,{recursive:true})
    if (!lstatSync(path).isDirectory()) return {status:'unavailable'}
    if (value.name) {
      const item = await localSkills('path',{name:value.name})
      if (item.status !== 'ok' || !('path' in item) || typeof item.path !== 'string' ||
          item.path !== join(path,value.name) || !lstatSync(item.path).isDirectory()) return {status:'unavailable'}
      path = item.path
    }
  }
  // Only absolute application-owned directories. Never pass a browser path or command.
  if (!/^[a-z]:[\\/]/i.test(path) || /["\0\r\n]/.test(path)) return {status:'unavailable'}
  return new Promise<{status:string}>(resolve => {
    const child = execFile(join(process.env.SystemRoot!, 'explorer.exe'), [path])
    child.once('error', () => resolve({status:'unavailable'}))
    child.once('spawn', () => resolve({status:'ok'}))
  })
}

export type OwnerResult = {status:string, [key:string]:unknown}
type Kind = 'skills'|'mcp'
const api = {skills:localSkills,mcp:localMcp}

// Perform the legacy import once per manager session. A CLI invocation can
// also initialize either kind. Both migration ledgers outlive local deletions.
export function localResources() {
  const pending = new Map<string,Promise<OwnerResult>>()
  function migrate(kind:Kind) {
    const key = join(homePath(),kind)
    const previous = pending.get(key)
    if (previous) return previous
    const task = Promise.resolve().then(async () => {
      const result:OwnerResult = await api[kind]('migrate',{})
      if (result.status !== 'ok') pending.delete(key)
      return result
    }).catch(() => {
      pending.delete(key)
      return {status:'unavailable'}
    })
    pending.set(key,task)
    return task
  }
  async function run(kind:Kind, step:string, input:unknown):Promise<OwnerResult> {
    const migrated = await migrate(kind)
    if (step === 'migrate') return migrated
    return api[kind](step, input)
  }
  async function handle(op:string,step:string,input:unknown = {}):Promise<OwnerResult> {
    if (op === 'skills' && ['list','compare','remove','toggle'].includes(step)) return run(op,step,input)
    if (op === 'mcp' && ['list','get','test','save','toggle','remove'].includes(step)) return run(op,step,input)
    if (op === 'local' && step === 'open') return openFolder(input)
    if (op !== 'local' || step !== 'info') throw new Error('Unknown resource operation')
    const count = async (kind:Kind) => {
      const list = await run(kind,'list',{}).catch(()=>null)
      return list?.status === 'ok' && Array.isArray(list.items) ? list.items.length : null
    }
    const dataDir = homePath()
    return {status:'ok',version,programDir,dataDir,skillsDir:join(dataDir,'skills'),mcpFile:join(dataDir,'mcp.json'),
      skills:await count('skills'),mcp:await count('mcp')}
  }
  return {run,handle}
}

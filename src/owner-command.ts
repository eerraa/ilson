// Resolve owner input without running a shell, package manager or target process.
import { statSync } from 'node:fs'
import { basename, delimiter, dirname, join, normalize } from 'node:path'
import { z } from 'zod'

export function identifiers(name:string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+/,'')
  const label = (/^[a-z]/.test(base) ? base : 'mcp-'+base).slice(0,40).replace(/-+$/,'')
  return {label,namespace:label === 'ilson' ? 'ilson_mcp' : label.replaceAll('-','_')}
}

export const isLocalDrivePath = (s:string) => /^[a-z]:[\\/][^:*?"<>|\0\r\n]*$/i.test(s)
const file = (s:string) => statSync(s,{throwIfNoEntry:false})?.isFile()
const invalid = {status:'invalid'} as const
const unsupported = {status:'unsupported'} as const
const unavailable = {status:'unavailable'} as const
const pkg = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*(?:@[\w.-]+|==[\w.-]+)?$/i
const runner = /^(?:npx(?:\.cmd)?|uvx(?:\.exe)?)$/i
const credential = /(?:^|[-_])(?:api[-_]?key|token|secret|password|authorization|bearer|auth)(?:=|$)|:\/\/[^/]*@|^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)/i

// Whitespace separates arguments except inside quotes. Preserve Windows paths,
// including literal backslashes. Never expand variables, globs or substitutions.
function words(line:string) {
  const argv:string[] = []
  let token = '', quote = '', started = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === quote) quote = ''
      else if (ch === '\\' && quote === '"' && line[i+1] === '"' && i+2 < line.length && !/\s/.test(line[i+2]!)) {
        token += '"'
        i++
      } else token += ch
    } else if (ch === '"' || ch === "'") {
      started = true
      quote = ch
    } else if (/\s/.test(ch)) {
      if (started) argv.push(token)
      started = false
      token = ''
    } else {
      started = true
      token += ch
    }
  }
  if (quote) return []
  if (started) argv.push(token)
  return argv
}

function executable(program:string) {
  if (isLocalDrivePath(program) && /\.exe$/i.test(program)) return normalize(program)
  if (!/^[\w-]+(?:\.exe)?$/i.test(program)) return
  const name = /\.exe$/i.test(program) ? program : program+'.exe'
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/,'$1')
    if (isLocalDrivePath(dir) && file(join(dir,name))) return join(dir,name)
  }
}

// Some Windows clients wrap package runners in cmd /c. Only recognize that
// exact form and invoke the resolved runner directly, never cmd.exe.
function wrappedRunner(program:string,args:string[]) {
  return /^cmd(?:\.exe)?$/i.test(program) && /^\/c$/i.test(args[0] ?? '') && runner.test(args[1] ?? '')
}

// Passive import has a stricter argument vocabulary than a typed command:
// never forward arbitrary profile strings, inline credentials or shell snippets.
export function importableArgs(program:string,args:string[]):boolean {
  if (wrappedRunner(program,args)) return importableArgs(args[1]!,args.slice(2))
  const viaPackage = runner.test(basename(program))
  const offset = viaPackage && ['-y','--yes'].includes(args[0]!) ? 1 : 0
  return args.every((arg,i) => !credential.test(arg) && (
    viaPackage && (i < offset || i === offset && pkg.test(arg)) ||
    /^(?:--?mcp|mcp|--stdio|stdio|serve|--transport)$/.test(arg) ||
    isLocalDrivePath(arg) && (viaPackage || /\.(?:m?js|cjs|py)$/i.test(arg))
  ))
}

export function resolveProgram(program:string,args:string[],workDir?:string) {
  if (wrappedRunner(program,args)) {
    program = args[1]!
    args = args.slice(2)
  }
  if (/^(?:cmd|powershell|pwsh|wscript|cscript|mshta)(?:\.exe)?$/i.test(basename(program))) return unsupported
  if (!program || program.length > 256 || args.length > 64 || args.some(a=>a.length>4096 || /[\0\r\n]/.test(a)))
    return invalid
  if (args.some(a=>credential.test(a)) || workDir && !isLocalDrivePath(workDir)) return unsupported
  const name = basename(program)
  const isNpx = /^npx(?:\.cmd)?$/i.test(name)
  const packaged = runner.test(name)
  const packageName = args[isNpx && ['-y','--yes'].includes(args[0]!) ? 1 : 0]
  if (packaged && (!pkg.test(packageName ?? '') || args.some(a=>/[&|<>^%!"\x60$()]/.test(a)))) return unsupported
  if (isNpx && name !== program && !isLocalDrivePath(program)) return unsupported
  const binary = isNpx ? name === program ? 'node' : join(dirname(program),'node.exe') : program
  if (!isLocalDrivePath(binary) && !/^[\w-]+(?:\.exe)?$/i.test(binary)) return unsupported
  const command = executable(binary)
  if (!command || command.length > 256 || !file(command)) return unavailable
  const script = args.find(a=>isLocalDrivePath(a) && /\.(?:m?js|cjs|py)$/i.test(a))
  const cwd = normalize(workDir ?? dirname(!packaged && script ? script : command))
  if (cwd.length > 256 || !statSync(cwd,{throwIfNoEntry:false})?.isDirectory()) return unavailable
  if (isNpx) {
    // npx.cmd is a shell script. Invoke the JS entrypoint of that Node installation directly.
    const cli = join(dirname(command),'node_modules/npm/bin/npx-cli.js')
    if (!file(cli)) return unavailable
    args = [cli,...args]
  }
  const hint = packaged ? packageName!.split('/').at(-1)!.split(/@|==/)[0]! : basename(script ?? command).replace(/\.[^.]+$/,'')
  const target = [command,...args].map(a=>!a || /[\s"]/.test(a) ? '"'+a.replaceAll('"','\\"')+'"' : a).join(' ')+'\n'+cwd
  if (args.length > 64 || target.length > 4096) return unsupported
  return {status:'ok',item:{...identifiers(hint),target},source:{command,args,cwd,isolatedHome:true}} as const
}

export function resolveCommand(input:unknown) {
  const result = z.strictObject({command:z.string().trim().min(1).max(8192)}).safeParse(input)
  if (!result.success || /[\0\r\n]/.test(result.data.command)) return invalid
  const [program,...args] = words(result.data.command)
  if (!program) return invalid
  if (args.some(a=>/[&|<>]/.test(a))) return unsupported
  try { return resolveProgram(program,args) } catch { return unavailable }
}

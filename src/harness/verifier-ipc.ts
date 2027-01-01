import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { isHostVerifier } from '../core/grant-life.ts'
import { markPrefix } from '../marks.ts'
import { homePath } from '../state.ts'
import { ManagedError, parse, reject } from './managed-records.ts'
import { authenticateVerifier, reconcileVerifierCredentials, signRequest, verifierRequest, type VerifierRequest } from './verifier-host.ts'

// Outside markPrefix: router ownership/drain scans count every pipe with that prefix.
export const verifierPipeName = (home: string) => 'verifier-' + markPrefix(home)

// Node's net.Server cannot specify a Windows pipe DACL. A local transport
// helper owns one asynchronous pipe instance, never the database or key.
// Limit the untrusted frame before decoding it and deny network logons.
const broker = String.raw`
$ErrorActionPreference='Stop'
$parent=[Diagnostics.Process]::GetProcessById([int]$env:ILSON_ROUTER_PID)
$acl=[IO.Pipes.PipeSecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$net=[Security.Principal.SecurityIdentifier]::new('S-1-5-2')
$acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($net,'FullControl','Deny'))
$acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($me,'FullControl','Allow'))
$pipe=[IO.Pipes.NamedPipeServerStream]::new($env:ILSON_VERIFIER_PIPE,'InOut',1,'Byte','Asynchronous',16384,16384,$acl)
$buf=[byte[]]::new(16384)
function Send-Line([string]$line) {
  $bytes=[Text.Encoding]::ASCII.GetBytes($line+[char]10)
  if(!$pipe.WriteAsync($bytes,0,$bytes.Length).Wait(2000)){throw 'timeout'}
}
try {
  while(!$parent.HasExited){
    $wait=$pipe.WaitForConnectionAsync()
    while(!$wait.Wait(500)){if($parent.HasExited){return}}
    try {
      $nonce=[guid]::NewGuid().ToString('N')
      Send-Line $nonce
      $count=0
      $timer=[Diagnostics.Stopwatch]::StartNew()
      do {
        $read=$pipe.ReadAsync($buf,$count,$buf.Length-$count)
        if(!$read.Wait(2000) -or $read.Result -eq 0 -or $timer.ElapsedMilliseconds -gt 3000){throw 'timeout'}
        $count+=$read.Result
      } while($buf[$count-1] -ne 10 -and $count -lt $buf.Length)
      $body=[Convert]::ToBase64String($buf,0,$count)
      [Console]::WriteLine($nonce+' '+$body)
      $response=[Console]::ReadLine()
      if(!$response){return}
      Send-Line $response
      [void]$pipe.ReadAsync($buf,0,1).Wait(500)
    } catch { } finally { if($pipe.IsConnected){$pipe.Disconnect()} }
  }
} finally { $pipe.Dispose() }
`

type Reply = { ok: false, code: string } | { ok: true, job: string, status: string, code?: number }
export function serveVerifier(db: DatabaseSync, dir: string,
    dispatch: (request: VerifierRequest, signal: AbortSignal) => Promise<Reply>, now: () => number) {
  let child: ChildProcessWithoutNullStreams | undefined
  let closing = false
  const controller = new AbortController()
  const name = verifierPipeName(dir)
  function start() {
    if (closing || process.platform !== 'win32') return
    try {
      reconcileVerifierCredentials(db,now())
      if (child) return
      if (!db.prepare(`SELECT 1 FROM connections c WHERE activated AND NOT revoked AND ${isHostVerifier('c.id')}`).get()) return
      const root = process.env.SystemRoot!
      const pipe = spawn(join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile','-NoLogo','-NonInteractive','-Command',broker], { windowsHide: true, env: {
          SystemRoot: root, SystemDrive: process.env.SystemDrive, PATH: join(root, 'System32'),
          TEMP: process.env.TEMP, TMP: process.env.TMP, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false',
          DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false', ILSON_VERIFIER_PIPE: name, ILSON_ROUTER_PID: String(process.pid),
        } })
      child = pipe
      pipe.on('error', () => pipe.kill())
      pipe.stdin.on('error', () => pipe.kill())
      pipe.stderr.resume()
      pipe.once('close', () => { child = undefined })
      createInterface({ input: pipe.stdout }).on('line', async line => {
        let reply: Reply
        try {
          if (closing) return
          const [nonce, encoded] = line.split(' ')
          if (!nonce || !encoded || !/^[0-9a-f]{32}$/.test(nonce)) reject('invalid_input')
          const req = authenticateVerifier(db, nonce, JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')))
          reply = await dispatch(req, controller.signal)
        } catch (e) {
          reply = { ok: false, code: e instanceof ManagedError ? e.message : 'verifier_unavailable' }
        }
        if (!closing && pipe.stdin.writable) pipe.stdin.write(JSON.stringify(reply) + '\n')
      })
    } catch { /* A failed local transport must never enable an HTTP fallback. */ }
  }
  start()
  // Registration is allowed while a standalone router is already running.
  const poll = setInterval(start, 500)
  return () => {
    closing = true
    clearInterval(poll)
    controller.abort()
    child?.kill()
  }
}

function exchange(path: string, sign: ReturnType<typeof signRequest>, timeout: number) {
  return new Promise<Reply>((resolve, rejectPromise) => {
    const socket = createConnection(path)
    let connected = false, sent = false, pending = ''
    const timer = setTimeout(() => socket.destroy(), timeout)
    socket.on('connect', () => { connected = true })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      clearTimeout(timer)
      rejectPromise(new ManagedError(connected ? 'verifier_unavailable' : 'verifier_offline'))
    })
    socket.on('data', data => {
      pending += data.toString('ascii')
      if (pending.length > 4096) return socket.destroy()
      if (!pending.endsWith('\n')) return
      try {
        if (!sent) {
          const nonce = pending.trim()
          if (!/^[0-9a-f]{32}$/.test(nonce)) return socket.destroy()
          sent = true
          pending = ''
          socket.write(JSON.stringify(sign(nonce)) + '\n')
        } else {
          const result = JSON.parse(pending)
          resolve(parse(z.union([
            z.strictObject({ ok: z.literal(false), code: z.string().regex(/^[a-z_]{1,64}$/) }),
            z.strictObject({ ok: z.literal(true), job: z.uuid(), status: z.string().regex(/^[a-z_]{1,32}$/), code: z.int().optional() }),
          ]), result))
          socket.end('\n')
        }
      } catch { socket.destroy() }
    })
  })
}

export async function hostVerifierRequest(data: unknown): Promise<Reply> {
  const request = parse(verifierRequest, data)
  let sign
  try { sign = signRequest(request) } catch { reject('verifier_credential_unavailable') }
  const path = '//./pipe/' + verifierPipeName(homePath())
  const until = performance.now() + 5000
  while (performance.now() < until) {
    try { return await exchange(path, sign, until - performance.now()) }
    catch (e) {
      if (!(e instanceof ManagedError) || e.message !== 'verifier_offline') throw e
      await delay(80)
    }
  }
  reject('verifier_unavailable')
}

const command = verifierRequest.omit({ tool: true })
export async function runHostVerifier(input: unknown) {
  return hostVerifierRequest({ ...parse(command, input), tool: 'pc_exec' })
}
export async function queryHostVerifier(input: unknown) {
  return hostVerifierRequest({ ...parse(command, input), tool: 'pc_job' })
}

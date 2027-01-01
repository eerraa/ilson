import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

type Sample = { Name: string, ProcessId: number, ParentProcessId: number, WorkingSetSize: number }
export async function processes(parents: number[], pids: number[] = []) {
  const shell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const filter = [...parents.map(id => 'ParentProcessId=' + id), ...pids.map(id => 'ProcessId=' + id)].join(' OR ')
  const fields = 'Name,ProcessId,ParentProcessId,WorkingSetSize'
  const script = `$p = Get-CimInstance Win32_Process -Filter "${filter}" -Property ${fields} | Select-Object ${fields}
    ConvertTo-Json -InputObject @($p) -Compress`
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 10000 })
  return JSON.parse(stdout) as Sample[]
}

export function alive(pid: number) {
  try { process.kill(pid, 0); return true } catch { return false }
}

// Run the router separately so the load client's heap is absent from its working set.
if (process.argv[2] === 'load-router' && process.send) {
  const { startRouter } = await import('../../src/router.ts')
  const router = await startRouter({ local: true, port: 0, shareLocalPorts: true })
  process.send({ url: router.url })
  const seen = new Set<string>()
  const observe = setInterval(() => {
    for (const [key, worker] of router.workers) {
      if (worker.state !== 'ready' || seen.has(key)) continue
      seen.add(key)
      process.send!({ key, launcher: worker.child.pid, time: Date.now() })
    }
    if (seen.size === 10) clearInterval(observe)
  }, 2)
  process.once('disconnect', () => {
    clearInterval(observe)
    router.http.close()
    router.http.closeAllConnections()
  })
}

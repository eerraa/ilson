import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mark, markPrefix } from '../marks.ts'
import { digest, reject } from './managed-records.ts'

const key = (text: string) => digest(text).slice(0, 24)
export const lockFile = (home: string, runId: string) => join(home, 'managed-locks', 'run-' + key(runId) + '.lock.json')

async function claim(name: string, code: string) {
  try { return await mark(name) } catch { reject(code) }
}

// Run first, session second. A new Pi history has a name before its first JSONL flush.
export async function acquireManagedLock(home: string, runId: string, attemptId: string, sessionDirReal: string,
    sessionFile: string, recover: () => void) {
  const prefix = markPrefix(home)
  const run = await claim(prefix + 'run-' + key(runId), 'run_locked')
  const path = lockFile(home, runId)
  const holderId = randomUUID()
  const tmp = path + '.' + holderId
  let session: Awaited<ReturnType<typeof mark>> | undefined
  try {
    const dir = join(home, 'managed-locks')
    mkdirSync(dir, { recursive: true })
    if (realpathSync.native(dir) !== dir || lstatSync(dir).isSymbolicLink()) reject('invalid_lock_directory')
    if (existsSync(path)) {
      recover()
      rmSync(path)
      reject('crash_recovered_uncertain')
    }
    const file = join(sessionDirReal, sessionFile)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file)) reject('session_binding_mismatch')
    session = await claim(prefix + 'sess-' + key(file.toLowerCase()), 'session_locked')
    writeFileSync(tmp, JSON.stringify({ holderId, pid: process.pid, runId, attemptId, sessionDirReal, sessionFile,
      acquiredAt: Date.now() }), { flag: 'wx' })
    renameSync(tmp, path)
  } catch (error) {
    session?.close()
    run.close()
    rmSync(tmp, { force: true })
    throw error
  }
  let released = false
  return () => {
    if (released) return
    released = true
    session.close()
    try {
      if (JSON.parse(readFileSync(path, 'utf8')).holderId === holderId) rmSync(path)
    } finally { run.close() }
  }
}

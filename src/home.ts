import { renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// The program tree is replaceable. Keep all owner state in the same profile,
// including the protected OAuth records used by the isolated catalog bridge.
export function homePath() {
  return resolve(process.env.ILSON_HOME || join(homedir(), '.ilson'))
}

// A Windows reader may briefly hold the target open. Callers own the temporary file and its cleanup.
export function replaceHomeFile(temporary: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(temporary, target); return }
    catch (error) {
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
    }
  }
}

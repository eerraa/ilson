import { closeSync, existsSync, fsyncSync, openSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// The program tree is replaceable. Keep all owner state in the same profile,
// including the protected OAuth records used by the isolated catalog bridge.
export function homePath() {
  if (!process.env.ILSON_HOME && process.env.NODE_TEST_CONTEXT) throw new Error('Tests require a private ILSON_HOME')
  return resolve(process.env.ILSON_HOME || join(homedir(), '.ilson'))
}

// Node as an owner types it in the program folder. The app has its own there, which a shell finds only with .\ in front.
export function nodeCommand() {
  return existsSync(join(import.meta.dirname, '../node.exe')) ? '.\\node.exe' : 'node'
}

// A Windows reader may briefly hold the target open. Callers own the temporary file and its cleanup.
// Its bytes are on the disk before it takes the name: after a power cut the new name could else stand for a file of zeros.
export function replaceHomeFile(temporary: string, target: string) {
  const file = openSync(temporary, 'r+')
  try { fsyncSync(file) } finally { closeSync(file) }
  for (let attempt = 0; ; attempt++) {
    try { renameSync(temporary, target); return }
    catch (error) {
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
    }
  }
}

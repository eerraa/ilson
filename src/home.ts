import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// The program tree is replaceable. Keep all owner state in the same profile,
// including the protected OAuth records used by the isolated catalog bridge.
export function homePath() {
  return resolve(process.env.ILSON_HOME || join(homedir(), '.ilson'))
}

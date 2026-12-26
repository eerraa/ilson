import { lstatSync } from 'node:fs'
import { join } from 'node:path'

// Only these directories supply executable source. In particular, guidance/upstream is never shipped.
export const sourceDirs = ['src', 'src/core', 'src/worker', 'src/runtime', 'src/harness', 'src/harness/transports', 'src/guidance']

// Check both the offline installer and the stage used for either Windows package.
export function checkRuntime(stage) {
  for (const file of [
    'src/core/agents.ts', 'src/runtime/router.ts', 'src/harness/hooks.ts', 'src/harness/transports/files.ts',
    'src/harness/transports/managed-pi-dot.ts', 'src/harness/transports/managed-dot-reads.ts', 'src/guidance/profiles.json',
    'src/pi-profile.ts', 'src/codex-guidance.ts', 'src/managed-dot-reads.ts',
    'src/cli.ts', 'src/host-child.ts', 'src/management-input.ts', 'src/management-state.ts', 'src/grant-stop.ts', 'src/managed-pi-host.ts',
    'src/managed-pi-dot.ts', 'src/pi-task.ts', 'src/state.ts', 'src/verifier.ts', 'src/verifier-ipc.ts',
  ]) {
    if (!lstatSync(join(stage, file), { throwIfNoEntry: false })?.isFile()) throw Error('Missing runtime file: ' + file)
  }
}

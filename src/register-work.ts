import { createRequire } from 'node:module'
import { registerWorkHooks, type WorkHooks } from './core/work.ts'

// Node 24 can load a synchronous ESM graph on first use. No await between
// checking the binding table and enforcing a call or updating its transaction.
const require = createRequire(import.meta.url)
let hooks: WorkHooks | undefined
registerWorkHooks(() => hooks ??= (require('./harness/hooks.ts') as typeof import('./harness/hooks.ts')).hooks)

export async function runHostCommand(command: string, args: string[], input: (limit: number) => Promise<unknown>, now: () => number) {
  const { managedCli } = await import('./harness/managed-cli.ts')
  return managedCli(command, args, input, now)
}

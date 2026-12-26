// Optional, per-task host policy. The trusted host supplies the authorized operations
// and fingerprints the entire task input set, including tests. Never use model claims
// for these callbacks. A passed check is evidence for this revision only.
type Result<T> = { value: T }
type Actions<T> = {
  revision(): string
  inspect(): Promise<Result<T>>
  edit(args: readonly string[]): Promise<Result<T>>
  check(args: readonly string[]): Promise<Result<T> & { passed: boolean }>
}

export function createWorkflow<T>(actions: Actions<T>, options: { preflight: boolean }) {
  let revision = actions.revision()
  let next: 'inspect' | 'edit' | 'check' | 'verified' = 'inspect'
  let original = options.preflight
  let busy = false

  function status() {
    if (!revision || revision !== actions.revision()) throw new Error('Task inputs changed')
    return { revision, next, busy }
  }

  // Extensions may issue multiple calls in one turn. Reserve the transition
  // before the first await. An incomplete edit leaves a stale base, never a pass.
  async function perform(op: 'inspect' | 'edit' | 'check', base: string, args: readonly string[] = []) {
    status()
    if (busy || base !== revision) throw new Error('Busy or stale request')
    if (next === 'verified' ? op === 'inspect' : op !== next) throw new Error('Out of order')
    busy = true
    try {
      if (op === 'inspect') {
        const result = await actions.inspect()
        status()
        next = original ? 'check' : 'edit'
        return result.value
      }
      if (op === 'edit') {
        const result = await actions.edit(args)
        const updated = actions.revision()
        if (!updated || updated === revision) throw new Error('Edit did not change revision')
        revision = updated
        next = 'check'
        return result.value
      }
      // A new check supersedes the old pass, even if the checker fails to start.
      next = 'check'
      const result = await actions.check(args)
      status()
      next = result.passed === true && !original ? 'verified' : 'edit'
      original = false
      return result.value
    } finally {
      busy = false
    }
  }
  return { status, perform }
}

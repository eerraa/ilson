import './register-work.ts'
import { hasHostVerifier } from './core/grant-life.ts'
import { startRouter as start, type LocalServices, type Options } from './runtime/router.ts'
import { hasTable, shutdownCount } from './state.ts'
export type { ToolProvider } from './runtime/router.ts'

// A host may register after startup. Only the local services wait for this poll.
// The worker checks authority synchronously on every call, including the first one.
const localServices: LocalServices = ({ db, engine, dir, settings, boot, generation, now }) => {
  let closed = false
  let loading = false
  let closeReads: (() => void) | undefined
  let closeVerifier: (() => void) | undefined
  async function attach() {
    if (loading || closed) return
    loading = true
    try {
      if (!hasTable(db, 'managed_bindings') &&
          !hasHostVerifier(db)) return
      const [{ servePiReads }, { serveVerifier }, { dispatchVerifier }] = await Promise.all([
        import('./harness/managed-pi-rpc.ts'), import('./harness/verifier-ipc.ts'), import('./harness/verifier.ts'),
      ])
      if (closed) return
      closeReads ??= servePiReads(db, engine, boot, now)
      closeVerifier ??= serveVerifier(db, dir, (request, signal) => {
        if (shutdownCount(db) !== generation) throw new Error('Shutdown requested')
        return dispatchVerifier(db, engine, settings, request, signal, now)
      }, now)
      clearInterval(timer)
    } catch { /* Retry local service discovery. Never fall back to HTTP. */ }
    finally { loading = false }
  }
  const timer = setInterval(attach, 500)
  void attach()
  return () => {
    closed = true
    clearInterval(timer)
    closeReads?.()
    closeVerifier?.()
  }
}

export function startRouter(options: Options = {}) {
  return start(options, localServices)
}

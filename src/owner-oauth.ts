import { z } from 'zod'
import { endpoint } from './worker/mcp-http.ts'
import { login, loginSaved, logout } from './worker/mcp-oauth.ts'
import { blocked, type Wall } from './worker/call-error.ts'

const target = z.strictObject({ url:z.string().max(2048), account:z.string() })
type Attempt = {
  key:string, controller:AbortController, state:'pending' | 'succeeded' | 'failed' | 'cancelled', wall?:Wall
}
export type Consent = { open:(link:URL) => Promise<void>, root?:string }

// Scoped to one authenticated manager session. Never return the authorization
// link, callback, provider error or tokens to the page.
export function ownerOAuth({ open, root }: Consent) {
  let current: Attempt | undefined
  function cancel() {
    if (current?.state === 'pending') {
      current.controller.abort()
      current.state = 'cancelled'
    }
  }

  function handle(step: string, input: unknown) {
    const { url:address, account } = target.parse(input)
    const url = endpoint(address)
    const key = JSON.stringify([address, account])
    const saved = loginSaved(url, account, root)
    if (current?.state === 'succeeded' && current.key === key && !saved) current = undefined
    if (current?.state === 'pending' && current.key !== key) return { saved, state:'busy' }
    if (step === 'login' && current?.state !== 'pending') {
      const attempt: Attempt = { key, controller:new AbortController(), state:'pending' }
      current = attempt
      const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(300_000)])
      void login(url, account, link => {
        void open(link).catch(() => attempt.controller.abort())
      }, signal, root).then(
        () => { attempt.state = 'succeeded' },
        error => { if (attempt.state === 'pending') Object.assign(attempt, { state:'failed', wall:blocked(error)?.wall }) },
      )
    } else if (step === 'cancel') {
      if (current?.key === key) cancel()
    } else if (step === 'logout') {
      cancel()
      logout(url, account, root)
      current = undefined
    } else if (step !== 'status' && step !== 'login') throw new Error('Unknown OAuth action')
    const attempt = current?.key === key ? current : undefined
    return { saved:step === 'logout' ? false : saved, state:attempt?.state ?? 'idle', wall:attempt?.wall }
  }
  return { handle, cancel }
}

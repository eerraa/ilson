// Who may use the web manager. Ilson.exe opens it with a one-use ticket, which becomes a session. The browser then makes a
// key that never leaves it, and the manager keeps the public half for 30 days from the last use, so a bookmark or a reload
// opens the page by a signature. Neither a cookie, which every loopback port would share, nor a stored bearer opens it.
import { randomBytes, randomUUID, webcrypto } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { replaceHomeFile } from './home.ts'

export const browserDays = 30
const algorithm = { name:'ECDSA', namedCurve:'P-256' }
const token = z.string().regex(/^[\w-]{43}$/)
const signature = z.string().regex(/^[\w-]{86}$/)
// An uncompressed P-256 point.
const publicKey = z.string().regex(/^B[\w-]{86}$/)
export const accessRequest = z.discriminatedUnion('op', [
  z.strictObject({ op:z.literal('exchange'), ticket:token }),
  z.strictObject({ op:z.literal('remember'), session:token, publicKey }),
  z.strictObject({ op:z.literal('challenge'), publicKey }),
  z.strictObject({ op:z.literal('resume'), publicKey, challenge:token, signature }),
])
const stored = z.array(z.object({ publicKey, origin:z.string(), expiresAt:z.number() })).max(16)

export function browserAccess(file: () => string, sessionMs = 8 * 60 * 60_000) {
  let origin = ''
  let browsers: z.output<typeof stored> = []
  try { browsers = stored.parse(JSON.parse(readFileSync(file(), 'utf8'))) } catch { /* None yet, or damaged: Ilson.exe opens the page once more. */ }
  const tickets = new Map<string, number>()
  const sessions = new Map<string, { until: number, resumed: boolean }>()
  const challenges = new Map<string, { publicKey: string, until: number }>()

  function issue<T>(map: Map<string, T>, value: T, limit: number) {
    const id = randomBytes(32).toString('base64url')
    if (map.size >= limit) map.delete(map.keys().next().value!)
    map.set(id, value)
    return id
  }
  const session = (resumed: boolean) => issue(sessions, { until:Date.now() + sessionMs, resumed }, 64)
  const valid = (id: string | undefined) => id !== undefined && (sessions.get(id)?.until ?? 0) > Date.now()
  // Each key counts only at the address it was made on. While this manager uses another port, whatever answers on the usual
  // one could have that browser sign for it.
  const known = (key?: string) => browsers.filter(b => (key === undefined || b.publicKey === key) && b.origin === origin && b.expiresAt > Date.now())
  function save(list = browsers) {
    // No data folder is made for it.
    if (!existsSync(dirname(file()))) return
    const temporary = file() + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temporary, JSON.stringify(list) + '\n', { flag:'wx', mode:0o600 })
      replaceHomeFile(temporary, file())
    } finally { rmSync(temporary, { force:true }) }
  }
  // Every use starts the days again.
  function keep(key: string) {
    const expiresAt = Date.now() + browserDays * 86_400_000
    browsers = [{ publicKey:key, origin, expiresAt }, ...browsers.filter(b => b.publicKey !== key && b.expiresAt > Date.now())].slice(0, 16)
    try { save() } catch { /* Kept until this manager ends. */ }
    return expiresAt
  }

  return {
    bind(address: string) { origin = address },
    ticket: () => issue(tickets, Date.now() + 10 * 60_000, 16),
    valid,
    save,
    count: () => known().length,
    // Ends every other tab. The one that asked stays until it is closed or loaded again.
    forget(asking: string) {
      // On disk first: a list that could not be cleared must not look cleared.
      save([])
      browsers = []
      tickets.clear()
      challenges.clear()
      for (const id of sessions.keys()) if (id !== asking) sessions.delete(id)
    },
    async answer(body: z.output<typeof accessRequest>) {
      if (body.op === 'exchange') {
        const until = tickets.get(body.ticket) ?? 0
        tickets.delete(body.ticket)
        return until > Date.now() ? { session:session(false) } : undefined
      }
      const key = await webcrypto.subtle.importKey('raw', Buffer.from(body.publicKey, 'base64url'), algorithm, false, ['verify'])
      if (body.op === 'remember') {
        // Only a session that came from Ilson.exe adds a browser, never one that a browser resumed.
        return valid(body.session) && !sessions.get(body.session)!.resumed ? { expiresAt:keep(body.publicKey) } : undefined
      }
      if (!known(body.publicKey).length) return
      if (body.op === 'challenge') return { challenge:issue(challenges, { publicKey:body.publicKey, until:Date.now() + 30_000 }, 16) }
      const asked = challenges.get(body.challenge)
      challenges.delete(body.challenge)
      const open = () => asked?.publicKey === body.publicKey && asked.until > Date.now() && known(body.publicKey).length > 0
      if (!open()) return
      const message = Buffer.from('ilson-manager-v1\n' + origin + '\n' + body.challenge)
      if (!await webcrypto.subtle.verify({ name:'ECDSA', hash:'SHA-256' }, key, Buffer.from(body.signature, 'base64url'), message) || !open()) return
      // A session for each tab, so that forgetting can end the others.
      return { session:session(true), expiresAt:keep(body.publicKey) }
    },
  }
}

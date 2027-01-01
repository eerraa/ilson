// This browser's own key for the manager. It is made once and cannot be read out, not even by this page; the manager on this
// PC keeps only the public half (src/browser-access.ts). A signature with it opens the page from a bookmark or after a
// reload. Where the browser blocks its storage, only the tab that Ilson.exe opened works.
const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
const text = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function store(mode, act) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('ilson-manager', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('keys')
    open.onsuccess = () => resolve(open.result)
    open.onerror = open.onblocked = () => reject(open.error ?? Error('IndexedDB'))
  })
  try {
    return await new Promise((resolve, reject) => {
      const change = db.transaction('keys', mode)
      const request = act(change.objectStore('keys'))
      change.oncomplete = () => resolve(request.result)
      change.onerror = change.onabort = () => reject(change.error ?? Error('IndexedDB'))
    })
  } finally { db.close() }
}
const load = () => store('readonly', keys => keys.get('current')).catch(() => undefined)
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ilson-manager') : null
// Another tab was just opened by Ilson.exe, so this one may work again.
export const onRemembered = act => { if (channel) channel.onmessage = act }

// ask(body) resolves with the manager's answer, or with null when it refuses. Anything else is thrown.
export async function remember(ask, session) {
  try {
    let key = await load()
    if (!key) {
      const { publicKey, privateKey } = await crypto.subtle.generateKey(algorithm, false, ['sign', 'verify'])
      key = { publicKey: text(await crypto.subtle.exportKey('raw', publicKey)), privateKey }
    }
    if (!await ask({ op: 'remember', session, publicKey: key.publicKey })) return
    await store('readwrite', keys => keys.put(key, 'current'))
    channel?.postMessage('remembered')
  } catch { /* This tab works; the next one needs Ilson.exe. */ }
}

// A session, 'none' without a key, or 'refused' when the manager does not know the key any more.
export async function resume(ask) {
  const key = await load()
  if (!key) return { state: 'none' }
  const { publicKey, privateKey } = key
  const asked = await ask({ op: 'challenge', publicKey })
  if (asked) {
    const message = new TextEncoder().encode('ilson-manager-v1\n' + location.origin + '\n' + asked.challenge)
    const signature = text(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, message))
    const answer = await ask({ op: 'resume', publicKey, challenge: asked.challenge, signature })
    if (answer) return { state: 'ok', session: answer.session }
  }
  // The key stays: the next start of Ilson.exe takes it again.
  return { state: 'refused' }
}

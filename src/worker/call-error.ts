// A failed catalog call in words for the script that made it. Any other exception can hold diagnostics or paths of this PC,
// so the bridge passes on nothing but these and our own fail().
export class CallError extends Error {
  code: string
  // The server is well, so a session it holds goes on.
  keep: boolean
  wall?: Wall
  constructor(message: string, code = 'mcp_failed', keep = false, wall?: Wall) {
    super(message)
    this.code = code
    this.keep = keep
    this.wall = wall
  }
}

// What stands between this PC and a server on the network of a company or a hotel. A browser shows it, a program only fails.
// The owner's screens say it in their language.
const walls = {
  certificate: 'The PC does not trust the certificate of the MCP server (CODE). On a company network, the certificate of the company has to ' +
    'be installed in Windows. The owner can also check the date and time of the PC',
  proxy: 'The proxy of the network asks for a sign-in (HTTP 407). The owner can ask the administrator of the network',
  redirect: 'The address of the MCP server leads to another address or a web page. The owner can open it in a browser on the PC: ' +
    'the address may be wrong, or the network may have a sign-in page',
}
export type Wall = keyof typeof walls

export function blocked(error: unknown) {
  for (let e = error, fetched = false; e instanceof Error; fetched ||= e.message === 'fetch failed', e = e.cause) {
    const { message } = e, code = String((e as NodeJS.ErrnoException).code ?? '')
    const wall = message.startsWith('Unexpected content type: text/html') || fetched && message === 'unexpected redirect' ? 'redirect'
      : !fetched ? undefined
      : /^(?!ERR_SSL).*(CERT|SIGNATURE)/.test(code) ? 'certificate'
      // fetch turns the 407 of a proxy on the way into an error without a word or a code. A proxy set for this program is named.
      : !message && !code || message.includes('(407)') ? 'proxy' : undefined
    if (wall) return new CallError(walls[wall].replace('CODE', code), undefined, undefined, wall)
  }
}

// The reason usually stands first in an error, and the last lines of a log at its end.
export function clip(text: string, max: number) {
  if (text.length <= max) return text
  const tail = Math.floor(max / 4)
  return text.slice(0, max - tail).toWellFormed() + '\n[' + (text.length - max) + ' characters left out]\n' + text.slice(-tail).toWellFormed()
}

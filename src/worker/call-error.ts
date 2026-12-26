// A failed catalog call in words for the script that made it. Any other exception can hold diagnostics or paths of this PC,
// so the bridge passes on nothing but these and our own fail().
export class CallError extends Error {
  code: string
  // The server is well, so a session it holds goes on.
  keep: boolean
  constructor(message: string, code = 'mcp_failed', keep = false) {
    super(message)
    this.code = code
    this.keep = keep
  }
}

// The reason usually stands first in an error, and the last lines of a log at its end.
export function clip(text: string, max: number) {
  if (text.length <= max) return text
  const tail = Math.floor(max / 4)
  return text.slice(0, max - tail).toWellFormed() + '\n[' + (text.length - max) + ' characters left out]\n' + text.slice(-tail).toWellFormed()
}

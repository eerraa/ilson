// A local host sends a single JSON value. The limit counts decoded UTF-16 units. Errors carry no request data.
export async function readJsonInput(limit: number): Promise<unknown> {
  let text = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    text += chunk
    if (text.length > limit) throw new Error()
  }
  return JSON.parse(text)
}

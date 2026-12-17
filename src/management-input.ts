// Manager sends a single JSON value. Limits count decoded UTF-16 units.
// Keep errors free of request data. Some callers deliberately omit stderr.
export async function readJsonInput(limit: number): Promise<unknown> {
  let text = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    text += chunk
    if (text.length > limit) throw new Error()
  }
  return JSON.parse(text)
}

export async function runManagement(
  handle: (step: string, input: unknown) => unknown, limit: number, failure?: string,
) {
  try {
    console.log(JSON.stringify(await handle(process.argv[2] ?? '', await readJsonInput(limit))))
  } catch {
    if (failure) console.error(failure)
    process.exitCode = 1
  }
}

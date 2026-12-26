import { readFileSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { prepare, registration } from './core/catalog.ts'
export * from './core/catalog.ts'

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (command === 'prepare' && args.length === 2) {
      const result = await prepare(JSON.parse(readFileSync(args[0]!, 'utf8').replace(/^\uFEFF/, '')))
      writeFileSync(args[1]!, result.json, { flag: 'wx', mode: 0o600 })
      console.log(JSON.stringify({ count: result.count, sha256: result.digest }))
    } else if (command === 'register' && args.length === 4) {
      const { cli } = await import('./cli.ts')
      console.log(await cli(registration(args[0]!, args[1]!, args[2]!, args[3]!)))
    } else throw new Error('Expected prepare <source.json> <new-file> or register <connection> <label> <file> <sha256>')
  } catch (e) {
    console.error(e instanceof z.ZodError ? 'Invalid catalog source' : e instanceof Error ? e.message : 'Catalog operation failed')
    process.exitCode = 1
  }
}

import { closeSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { checkedOpen, parts } from './paths.ts'
import { fail, hash } from './protocol.ts'
import type { McpSource } from './catalog-types.ts'

function directory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  if (!lstatSync(path).isDirectory()) fail('refused_path', 'Expected a private directory')
}

function verified(path: string, digest: string, remaining: number) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.size > remaining) fail('invalid', 'Invalid catalog asset')
  const fd = checkedOpen(path, stat)
  try {
    const data = readFileSync(fd)
    if (BigInt(data.length) !== stat.size || hash(data) !== digest) fail('changed', 'Catalog asset changed')
    return data
  } finally { closeSync(fd) }
}

// The operator chooses individual files and hashes. No agent-supplied paths,
// writable links to the originals, profile import or recursive directory copy.
export function stageAssets(home: string, files: NonNullable<McpSource['assets']>) {
  if (!files.length || files.length > 32) fail('invalid', 'Invalid asset count')
  const cache = join(home, 'ilson-cache')
  const target = join(cache, 'assets')
  for (const path of [home, cache, target]) directory(path)
  const names = new Set<string>()
  let remaining = 64 * 1024 * 1024
  for (const { path, sha256 } of files) {
    const name = basename(path)
    if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) ||
        !name || parts(name).length !== 1 || names.has(name.toLowerCase()) || !/^[a-f0-9]{64}$/.test(sha256)) {
      fail('invalid', 'Invalid asset declaration')
    }
    names.add(name.toLowerCase())
    const source = verified(path, sha256, remaining)
    const copy = join(target, name)
    try { writeFileSync(copy, source, { flag: 'wx', mode: 0o600 }) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      verified(copy, sha256, source.length)
    }
    remaining -= source.length
  }
  return target
}

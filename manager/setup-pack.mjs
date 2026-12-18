// Build from an unpublished --manager stage. The bootstrap already embeds
// node.exe, so the archive records its checksum but omits the duplicate bytes.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

export function pack(stage, file) {
  const { name, version } = JSON.parse(readFileSync(join(stage,'package.json'),'utf8'))
  if (name !== 'ilson') throw new Error('Expected an Ilson stage')
  const files = [], chunks = []
  function visit(parent) {
    for (const entry of readdirSync(join(stage,parent), { withFileTypes:true })) {
      const path = parent + entry.name
      if (entry.isDirectory()) visit(path + '/')
      else if (entry.isFile()) {
        const bytes = readFileSync(join(stage,path))
        files.push({ path, size:bytes.length, hash:createHash('sha256').update(bytes).digest('hex') })
        if (path !== 'node.exe') chunks.push(bytes)
      } else throw new Error('Unexpected link or device in the package')
    }
  }
  visit('')
  const header = Buffer.from(JSON.stringify({ format:1, name, version, files }) + '\n')
  writeFileSync(file, gzipSync(Buffer.concat([header,...chunks]), { level:6 }), { flag:'wx' })
}

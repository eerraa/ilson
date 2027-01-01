// Fetches the programs that Ilson ships into bin/tools: ripgrep, which coding agents reach for first, and OpenAI's tunnel
// client. The official releases are pinned by hash. `node scripts/get-tools.mjs [archive.zip ...]` takes downloaded archives
// instead of the network.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// files: [path in the archive, name in bin/tools, hash of a program].
const rg = 'ripgrep-16.0.0-x86_64-pc-windows-msvc', client = 'tunnel-client-runtime-v0.0.23-windows-amd64'
const releases = [
  { url:`https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/${rg}.zip`,
    archive:'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931',
    files:[[rg + '/rg.exe', 'rg.exe', 'a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64'], [rg + '/LICENSE-MIT', 'LICENSE.ripgrep']] },
  { url:`https://github.com/openai/tunnel-client/releases/download/v0.0.23/${client}.zip`,
    archive:'8e3ec48552c29c9c5fe030c6217afbbf0c92550821ff56b06e1aa89157e983ad',
    files:[['tunnel-client-runtime.exe', 'tunnel-client-runtime.exe', 'a247a5b2fb67c18ea9633932ef61d001c451e73a49af51aaf164a0b77d24bc72'],
      ['LICENSE', 'LICENSE.tunnel-client'], ['NOTICE', 'NOTICE.tunnel-client'], [client + '-licenses.txt', 'LICENSES.tunnel-client.txt']] },
]
export const tools = releases.flatMap(release => release.files)

const hash = data => createHash('sha256').update(data).digest('hex')

// The installer copies only what this accepts.
export function checkTools(bin) {
  for (const [, file, expected] of tools) {
    let data
    try { data = readFileSync(join(bin, 'tools', file)) } catch { data = null }
    if (!data?.length || expected && hash(data) !== expected)
      throw new Error(`bin/tools/${file} is missing or not the pinned version. Run npm run get:tools`)
  }
}

async function get({ url, archive, files }, given) {
  const root = join(import.meta.dirname, '..')
  let data = given.find(data => hash(data) === archive)
  if (!data) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(`${url}: ${response.status}`)
    data = Buffer.from(await response.arrayBuffer())
  }
  if (hash(data) !== archive) throw new Error(`${url} does not have the pinned hash`)
  mkdirSync(join(root, '.tmp'), { recursive: true })
  const work = mkdtempSync(join(root, '.tmp', 'tools-'))
  try {
    writeFileSync(join(work, 'archive.zip'), data)
    execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', 'archive.zip'], { cwd: work, windowsHide: true })
    mkdirSync(join(root, 'bin', 'tools'), { recursive: true })
    for (const [source, file] of files) copyFileSync(join(work, source), join(root, 'bin', 'tools', file))
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 5 }) }
}

if (import.meta.main) {
  try {
    const given = process.argv.slice(2).map(file => readFileSync(file))
    if (given.some(data => !releases.some(release => release.archive === hash(data)))) throw new Error('An archive given is not one of the pinned releases')
    for (const release of releases) await get(release, given)
    checkTools(join(import.meta.dirname, '../bin'))
    console.log('bin/tools: ' + tools.map(([, file]) => file).join(', '))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

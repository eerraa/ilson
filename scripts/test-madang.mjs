// Runs Madang's tests that start this Ilson checkout, with Madang's own test runner.
//   node scripts/test-madang.mjs [<Madang checkout>] [-- <runner options, such as --only work-flow>]
// The checkout may also come from ILSON_TEST_MADANG_ROOT. Required after a change to src/host-child.ts,
// the host commands or a model transport. Without a checkout this fails; it never passes by skipping.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const expected = 5
const args = process.argv.slice(2)
const at = args.indexOf('--')
const [given, ...extra] = at < 0 ? args : args.slice(0, at)
const options = at < 0 ? [] : args.slice(at + 1)
const from = given ?? process.env.ILSON_TEST_MADANG_ROOT
const runner = from && join(resolve(from), 'test/run.mjs')
if (extra.length || !runner || !existsSync(runner)) {
  console.error(from ? 'No Madang test runner at ' + runner
    : 'Usage: node scripts/test-madang.mjs <Madang checkout> (or set ILSON_TEST_MADANG_ROOT)')
  process.exit(1)
}
const env = { ...process.env, MADANG_TEST_ILSON_ROOT: resolve(import.meta.dirname, '..'),
  DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false' }
const run = (list, stdio) => spawnSync(process.execPath, [runner, 'ilson', ...list],
  { cwd: resolve(from), env, stdio, encoding: 'utf8', windowsHide: true })

// A renamed or unmarked file must not leave the group unnoticed.
const listed = run(['--list'], 'pipe')
const files = listed.stdout?.match(/^ {2}\S+/gm)?.length ?? 0
if (listed.status !== 0 || files < expected) {
  console.error('Expected at least ' + expected + ' Madang tests that use Ilson, found ' + files + '\n' + (listed.stderr ?? ''))
  process.exit(1)
}
process.exitCode = run(options, 'inherit').status ?? 1

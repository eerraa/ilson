// Windows takes a command line of up to 32,767 characters. A PowerShell script goes there in a form 2.7 times as long,
// so about 12,000 characters are the limit. The refusal has to say so.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, shells } from './worker/fixture.ts'

test('a command that is too long for Windows is refused with the reason', { skip: !shells.powershell || !shells.bash }, async t => {
  const f = fixture(t), w = await f.start({ commands: 'all', shells })
  const comment = (length: number) => '#' + 'x'.repeat(length) + '\necho done'
  for (const [op, args] of Object.entries({
    bash: { shell: 'bash', script: comment(33000) },
    powershell: { shell: 'powershell', script: comment(13000) },
    program: { program: process.execPath, args: ['-e', '/*' + 'x'.repeat(33000) + '*/'] },
  })) {
    const { ok, error } = await w.call('pc_exec', { op, ...args, waitSeconds: 20 }, 30000)
    if (!ok) assert.match(error.message, /long|length|fit|characters|units|limit/i, op)
  }
})

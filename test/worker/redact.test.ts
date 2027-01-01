import assert from 'node:assert/strict'
import test from 'node:test'
import { display } from '../../src/inventory.ts'
import { audit, redact } from '../../src/worker/protocol.ts'

test('the log hides approval codes and tokens, never ordinary names', () => {
  assert.equal(redact('approve ABCD-2345 now'), 'approve [redacted] now')
  assert.equal(redact('code=WXYZ-9876'), 'code=[redacted]')
  for (const typed of ['abcd-2345', 'Abcd-Efg7', 'aaaa-2222']) assert.equal(redact(typed), '[redacted]')
  assert.equal(redact('x' + 'a1B_'.repeat(11)), '[redacted]')
  for (const name of ['team-lead', 'madang-break', 'docs/install-agent.md', 'INSTALL-AGENT.md', 'read-text']) assert.equal(redact(name), name)
  assert.equal(audit({ path: 'D:\\work\\team-lead\\README.md' }).path, 'D:\\work\\team-lead\\README.md')
  assert.equal(display('team-lead'), 'team-lead')
  assert.equal(display('ABCD-2345'), '—')
})

test('a logged command keeps what it does and loses its secrets', () => {
  const command = (script: string) => audit({ op: 'x', shell: 'bash', script }).command
  for (const script of ['npm test -- --grep "token refresh"', 'git grep token src/', 'ssh -p 22 host ls', 'python -m http.server 8000',
    'node build.mjs --keys 3', 'Get-Content .\\password-rules.md']) assert.equal(command(script), script)
  for (const script of ['login --password hunter2', 'login --password=hunter2', "login -Password 'hunter2 hunter2'", 'export DB_PASSWORD=hunter2',
    '$env:API_KEY = "hunter2"', 'curl -H "Authorization: Bearer hunter2" x', 'git clone https://me:hunter2@host/x.git', 'curl -u me:hunter2 x',
    '{"client_secret": "hunter2"}', 'setx GITHUB_TOKEN hunter2 & set GITHUB_TOKEN=hunter2']) assert.ok(command(script)!.includes('[redacted]'), script)
  assert.doesNotMatch(command("login -Password 'hunter2 hunter2' && curl -u me:hunter2 https://a:hunter2@b")!, /hunter2/)
  assert.equal(audit({ program: 'git', args: ['commit', '-m', 'two words'] }).command, 'git commit -m "two words"')
  assert.equal(audit({ program: 'C:\\Program Files\\a.exe', args: ['say "hi"'] }).command, '"C:\\Program Files\\a.exe" "say \\"hi\\""')
  assert.equal(audit({ program: 'catalog-sync-1', args: ['{"namespace":"brw","name":"doctor","input":"private"}'] }).command, undefined)
  assert.equal(audit({ script: 'return 1' }).command, undefined)
  assert.equal(command('a'.repeat(10) + ' b'.repeat(900))!.length, 600)
  const started = performance.now()
  command('password'.repeat(1024)); command('--token '.repeat(1024)); command('a-'.repeat(4096))
  assert.ok(performance.now() - started < 500)
})

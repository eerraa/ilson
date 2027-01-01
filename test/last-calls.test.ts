// "The tool server failed" says nothing about whether a call reached the PC. The owner's list of connections does.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { engine, full } from './engine/fixture.ts'
import { mcpCall } from './mcp-call.ts'

test('a connection shows its last good and its last failed call, and a refused call leaves a row in the log', async t => {
  const f = await engine(t, {}, {}, false, Date.now), info = await f.issue('--folder', f.project, ...full)
  const shown = async () => (await f.list('connections')).at(-1)
  const { body: list, headers } = mcpCall('tools/list')
  const send = async (token: string, body: string) => {
    const answer = await fetch(f.url + '/mcp', { method: 'POST', body, headers: { ...headers, Authorization: 'Bearer ' + token } })
    await answer.text()
    await delay(100) // Noted once the answer is out.
    return answer.status
  }
  assert.equal(await send(info.access_token, list), 200)
  const { lastCallAt, lastFailure } = await shown()
  assert.ok(Math.abs(Date.now() - Date.parse(lastCallAt)) < 60_000)
  assert.equal(lastFailure, null)
  const status = await send(info.access_token, 'no JSON')
  assert.ok(status >= 400)
  assert.equal((await shown()).lastFailure.status, status)

  // A client may try something this server refuses and go on: the good call right after it says that the connection works.
  assert.equal(await send(info.access_token, list), 200)
  const after = await shown()
  assert.ok(Date.parse(after.lastCallAt) > Date.parse(after.lastFailure.at))

  // Anybody can send these: one row at once, the rest only as a number.
  for (let i = 0; i < 4; i++) assert.equal(await send('wrong', list), 401)
  const path = join(f.home, 'engine.jsonl'), rows = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  assert.equal(rows.filter(row => row.event === 'Call refused' && row.status === 401).length, 1)
  assert.equal((await shown()).lastFailure.status, status)
})

test('calls are noted at once after the clock was set back', async t => {
  let ahead = 3_600_000
  const f = await engine(t, {}, {}, false, () => Date.now() + ahead), info = await f.issue('--folder', f.project, ...full)
  const { body, headers } = mcpCall('tools/list')
  const send = async (token: string) => {
    await (await fetch(f.url + '/mcp', { method: 'POST', body, headers: { ...headers, Authorization: 'Bearer ' + token } })).text()
    await delay(100) // Noted once the answer is out.
  }
  const refused = () => readFileSync(join(f.home, 'engine.jsonl'), 'utf8').split('"Call refused"').length - 1
  for (const [hour, rows] of [[3_600_000, 1], [0, 2]] as const) {
    ahead = hour
    await send(info.access_token)
    await send('wrong')
    const { lastCallAt } = (await f.list('connections')).at(-1)
    assert.ok(Math.abs(Date.now() + hour - Date.parse(lastCallAt)) < 60_000, lastCallAt)
    assert.equal(refused(), rows)
  }
})

// Tailscale and cloudflared keep an idle connection to the server for 90 seconds and send the next call on it.
// They cannot repeat a call that was cut off, so the server must not be the first to close.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { full, read, engine } from './engine/fixture.ts'
import { mcpCall } from './mcp-call.ts'

// The proxy, a second worker and the manager, apart from the server's own thread.
const outside = `
const { parentPort, workerData: { port, file, headers, body } } = require('node:worker_threads')
const { connect } = require('node:net'), { DatabaseSync } = require('node:sqlite'), { setTimeout: delay } = require('node:timers/promises')
const call = ['POST /mcp HTTP/1.1', 'Host: 127.0.0.1:' + port, 'Content-Length: ' + body.length, ...Object.entries(headers).map(h => h.join(': '))].join('\\r\\n') +
  '\\r\\n\\r\\n' + body
function open() {
  const socket = connect(port, '127.0.0.1')
  return () => new Promise(resolve => {
    socket.removeAllListeners('data').once('data', data => resolve(String(data).slice(0, 12)))
    socket.once('error', error => resolve(error.code)).once('close', () => resolve('closed'))
    socket.write(call)
  })
}
(async () => {
  const kept = open(), other = open(), db = new DatabaseSync(file)
  const first = await kept()
  await delay(5700)
  db.exec('BEGIN IMMEDIATE') // The manager saves something, and a call waits for that.
  const meanwhile = other()
  await delay(600)
  const second = kept()
  await delay(200)
  db.exec('COMMIT')
  parentPort.postMessage([first, await meanwhile, await second])
  db.close()
})()`

test('a call on a connection that was idle for a few seconds is answered', async t => {
  const f = await engine(t)
  const info = await f.issue('--folder', f.project, ...full)
  await f.run('grant', 'add', (await f.list('connections')).at(-1).label, 'one', '--folder', f.project, ...full)
  const call = mcpCall('tools/call', { name: 'pc_read', arguments: { agent: 'one', ...read } })
  const thread = new Worker(outside, { eval: true, workerData: { port: Number(new URL(f.url).port), file: join(f.home, 'state.db'),
    headers: { ...call.headers, Authorization: 'Bearer ' + info.access_token }, body: call.body } })
  t.after(() => thread.terminate())
  const answers = await new Promise((resolve, reject) => { thread.once('message', resolve).once('error', reject) })
  assert.deepEqual(answers, ['HTTP/1.1 200', 'HTTP/1.1 200', 'HTTP/1.1 200'])
})

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { setup } from '../fixture.ts'

export const full = ['--write', '--commands', 'all']
export const read = { path: 'test.txt' }
export const stall = { path: 'stall.txt', pattern: '^(a+)+$', literal: false }
export const long = (op: string) => ({ op, program: process.execPath, args: ['-e', 'setTimeout(()=>{},60000)'], waitSeconds: 0 })

export async function until(test: () => boolean, timeout = 5000) {
  const end = performance.now() + timeout
  while (!test()) {
    assert.ok(performance.now() < end, 'Timed out waiting for ' + test)
    await delay(10)
  }
}

let id = 0
type Data = Record<string, any>
export async function engine(t: TestContext, limits = {}, options = {}, shareLocalPorts = false, clock?: () => number) {
  const f = await setup(t, true, undefined, { shells: { powershell: null, bash: null }, limits, ...options }, shareLocalPorts, clock)
  const project = join(f.root, 'project')
  mkdirSync(project)
  writeFileSync(join(project, read.path), 'original')
  writeFileSync(join(project, stall.path), 'a'.repeat(60) + '!')
  let address = f.url
  async function connect(rights = full) {
    const info = await f.issue('--folder', project, ...rights)
    const { id: connection, label } = (await f.list('connections')).at(-1)
    async function rpc(method: string, params: object, signal?: AbortSignal) {
      const response = await fetch(address + '/mcp', {
        method: 'POST', signal, headers: { Authorization: 'Bearer ' + info.access_token,
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      })
      assert.equal(response.status, 200)
      const body = await response.json() as Data
      assert.ok(body.result, JSON.stringify(body.error))
      return body.result
    }
    function client(agent: string) {
      const key = connection + '/' + agent
      const worker = () => f.workers.get(key)
      async function call(name: string, args: object, signal?: AbortSignal) {
        const result = await rpc('tools/call', { name, arguments: { agent, ...args },
          _meta: { 'openai/session': 'session-example' } }, signal)
        assert.equal(result.content.length, 1)
        assert.equal(result.content[0].type, 'text')
        const value = JSON.parse(result.content[0].text) as Data
        assert.equal(!!result.isError, !!value.error)
        return value
      }
      async function ok(name: string, args: object) {
        const value = await call(name, args)
        assert.ok(!value.error, JSON.stringify(value.error))
        return value
      }
      async function error(name: string, args: object, code: string) {
        const value = await call(name, args)
        assert.equal(value.error?.code, code)
      }
      return { agent, key, worker, call, ok, error, state: join(f.home, 'agents', connection, agent) }
    }
    async function add(agent: string, rights = full, folder = project) {
      await f.run('grant', 'add', label, agent, '--folder', folder, ...rights)
      return client(agent)
    }
    return { connection, label, client, add, rpc }
  }
  return { ...f, project, connect, move: (url: string) => { address = url } }
}

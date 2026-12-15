import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { TestContext } from 'node:test'
import { markPrefix } from '../../src/marks.ts'
import type { Config } from '../../src/worker/protocol.ts'

export const launcher = resolve(import.meta.dirname, '../../bin/launcher.exe')
const entry = resolve(import.meta.dirname, '../../src/worker/main.ts')
const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const bash = 'C:\\Program Files\\Git\\bin\\bash.exe'
export const shells = { powershell: existsSync(pwsh) ? pwsh : null, bash: existsSync(bash) ? bash : null }
export const limits = { scriptReads: 8, scriptOutputTokens: 24576, scriptOutputBytes: 67108864, scriptOutputs: 16,
  answerBytes: 49152, jobOutputs: 256, maxWaitSeconds: 100, maxRunSeconds: 30, commands: 2, outputBytes: 1024 * 1024, jobOutputBytes: 16 * 1024 * 1024 }
export const node = (op: string, script: string) => ({ op, program: process.execPath, args: ['-e', script] })
type Message = Record<string, any>

export function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'ilson-worker-'))
  const root = join(folder, 'root'), stateDir = join(folder, 'state')
  const locks = new Map<string, string>()
  const workers: (() => Promise<void>)[] = []
  t.after(async () => {
    await Promise.all(workers.map(stop => stop()))
    assert.ok(folder.startsWith(join(tmpdir(), 'ilson-worker-')))
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  })
  mkdirSync(root)
  mkdirSync(stateDir)
  const { dev, ino } = statSync(root, { bigint: true })
  const rootId = { dev: String(dev), ino: String(ino) }
  function configuration(options: Partial<Config> = {}): Config {
    const incarnation = options.incarnation ?? randomUUID()
    return { t: 'hello', incarnation, mark: markPrefix(folder) + 'worker-' + incarnation,
      journalExpected: existsSync(join(options.stateDir ?? stateDir, 'journal.db')),
      connection: 'test', agent: 'one', root, rootId,
      stateDir, write: true, commands: 'none', programs: [], launcher, shells: { bash: null, powershell: null },
      identityEnv: { TEST_IDENTITY: 'agent' }, stripEnv: ['TEST_STRIP'], limits: { ...limits }, ...options }
  }
  async function start(options: Partial<Config> = {}, expectFatal = false, workerEnv: NodeJS.ProcessEnv = {}) {
    const config = configuration(options)
    const { incarnation } = config
    const env = { ...process.env }
    for (const key of Object.keys(workerEnv)) {
      for (const old of Object.keys(env)) if (old.toUpperCase() === key.toUpperCase()) delete env[old]
    }
    const child = spawn(launcher, [process.execPath, entry], {
      windowsHide: true, env: { ...env, TEST_STRIP: 'remove', TEST_KEEP: 'keep', ...workerEnv },
    })
    const ended = new Promise<void>(resolve => child.once('close', () => resolve()))
    const stop = async () => {
      if (child.exitCode === null && !child.killed) child.kill()
      await ended
    }
    workers.push(stop)
    const ready = Promise.withResolvers<Message>()
    const responses = new Map<number, (value: Message) => void>()
    const messages: Message[] = []
    let diagnostics = ''
    child.stderr.on('data', chunk => { diagnostics += chunk })
    child.stdin.on('error', () => {})
    child.once('close', () => {
      ready.reject(new Error('Worker exited ' + diagnostics))
      for (const resolve of responses.values()) resolve({ error: { code: 'lost', diagnostics } })
      for (const [key, value] of locks) if (value.startsWith(incarnation)) locks.delete(key)
    })
    let sequence = 0
    const send = (message: Message) => child.stdin.write(JSON.stringify(message) + '\n')
    const controls = { permit: (_: Message): boolean | undefined => true, lock: true, independentLocks: false,
      acquired: (_: Message, reply: () => void) => reply() }
    createInterface({ input: child.stdout }).on('line', line => {
      const m = JSON.parse(line)
      messages.push(m)
      if (m.t === 'ready' || m.t === 'fatal') ready.resolve(m)
      if (m.t === 'result') responses.get(m.id)?.(m)
      if (m.t === 'permit') {
        const ok = controls.permit(m)
        if (ok !== undefined) send({ t: 'permit', id: m.id, seq: m.seq, ok })
      }
      if (m.t === 'lock') {
        const owner = incarnation + '/' + m.id
        if (m.op === 'acquire') {
          const key = m.dev + '/' + m.ino
          const ok = controls.lock && (controls.independentLocks || !locks.has(key))
          if (ok && !controls.independentLocks) locks.set(key, owner)
          controls.acquired(m, () => { send({ t: 'lock', id: m.id, seq: m.seq, ok }) })
        } else {
          for (const [key, value] of locks) if (value === owner) locks.delete(key)
        }
      }
    })
    send(config)
    const first = await ready.promise
    assert.equal(first.t, expectFatal ? 'fatal' : 'ready', JSON.stringify(first))
    if (!expectFatal) assert.equal(first.incarnation, config.incarnation)

    async function call(tool: string, args: object, budgetMs = 10000) {
      const id = ++sequence
      const response = Promise.withResolvers<Message>()
      responses.set(id, response.resolve)
      const timer = setTimeout(() => response.reject(new Error('No response to ' + tool)), budgetMs + 2500)
      send({ t: 'call', id, tool, args, deadline: Date.now() + budgetMs })
      try {
        const m = await response.promise
        if (m.ok) assert.ok(Buffer.byteLength(JSON.stringify(m.result)) <= config.limits.answerBytes)
        return m
      } finally {
        clearTimeout(timer)
        responses.delete(id)
      }
    }
    async function ok(tool: string, args: object, budgetMs?: number) {
      const m = await call(tool, args, budgetMs)
      assert.equal(m.ok, true, JSON.stringify(m.error))
      return m.result as Message
    }
    async function error(tool: string, args: object, code: string, budgetMs?: number) {
      const m = await call(tool, args, budgetMs)
      assert.equal(m.error?.code, code, JSON.stringify(m))
      return m.error as Message
    }
    return { call, ok, error, stop, controls, messages, send, first }
  }
  return { folder, root, rootId, stateDir, start, configuration }
}


import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { startWebManager } from '../src/web-manager.ts'

// A data folder for one test, not made yet. The owner's must stay out of reach.
export function ownHome(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ilson-manager-')), previous = process.env.ILSON_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:3 })
  })
  return { root, home:process.env.ILSON_HOME = join(root, 'home') }
}

// What the page does with the link of Ilson.exe: its one-use ticket becomes a session.
export async function enter(url: string) {
  const { origin, hash } = new URL(url)
  const access = (body: object, extra = {}) => fetch(origin + '/access', { method:'POST',
    headers:{ origin, connection:'close', 'content-type':'application/json', 'sec-fetch-site':'same-origin', ...extra }, body:JSON.stringify(body) })
  const response = await access({ op:'exchange', ticket:hash.slice(1).split('.')[0] })
  assert.equal(response.status, 200)
  const { session } = (await response.json() as { value:{ session:string } }).value
  return { origin, session, access, authorization:'Bearer ' + session }
}

export async function openManager(...options: Parameters<typeof startWebManager>) {
  const manager = await startWebManager(...options)
  return { manager, ...await enter(manager.url) }
}

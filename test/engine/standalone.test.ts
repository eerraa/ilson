import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { activity } from '../../src/activity.ts'
import { engine, until } from './fixture.ts'

const guide = (name: string) => readFileSync(join(import.meta.dirname, '../../docs', name + '.md'), 'utf8').replaceAll('\r\n', '\n')
const practiceGuide = guide('practice')
const agentGuide = guide('agent')

// Exercise the published arguments and script bodies through the loopback MCP endpoint.
function sectionFor(heading: string) {
  const doc = heading === 'Read one file' ? practiceGuide : agentGuide
  const section = doc.split('### ' + heading + '\n')[1]?.split(/^##+ /m)[0]
  assert.ok(section, 'Missing guide section: ' + heading)
  return section
}

function example(heading: string, index = 0) {
  const match = [...sectionFor(heading).matchAll(/^```(json|js)\n([\s\S]*?)\n```$/gm)][index]
  assert.ok(match, 'Missing example in ' + heading)
  return match[1] === 'js' ? { agent: 'reader7', script: match[2] } : JSON.parse(match[2]!)
}

test('README example: compare failure lists locally and return just the new failure', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const reader = await c.add('reader7', ['--hours', '0.25'])
  const section = sectionFor('Compare test runs')
  const files = [...section.matchAll(/\$demo '(\w+\.txt)'\) -Value (.+) -Encoding ascii/g)]
  assert.deepEqual(files.map(m => m[1]), ['yesterday.txt', 'today.txt'])
  for (const [, file, values] of files) {
    const lines = [...values!.matchAll(/'(\w+)'/g)].map(m => m[1])
    writeFileSync(join(f.project, file!), lines.join('\r\n') + '\r\n')
  }
  const result = await reader.ok('pc_code', example('Compare test runs'))
  assert.deepEqual(result.value, ['checkout_retries'])
  assert.deepEqual(result.calls.map((r: { tool: string, code: string, count?: number }) => [r.tool, r.code, r.count]),
    [['pc_read', 'ok', 2]])
  assert.doesNotMatch(JSON.stringify(result), /login_timeout/)
})

test('standalone guides: read, summarize, recover after worker replacement and end access', async t => {
  const f = await engine(t)
  const c = await f.connect([])
  const reader = await c.add('reader7', ['--hours', '0.25'])
  for (const [name, text] of [['hello.txt', 'ilson-ready'], ['second.txt', 'ready']] as const) {
    assert.ok(practiceGuide.includes(`(Join-Path $demo '${name}') -Value '${text}'`))
    writeFileSync(join(f.project, name), text + '\r\n')
  }
  const read = example('Read one file')
  assert.deepEqual(read, { agent: reader.agent, path: 'hello.txt' })
  assert.equal((await reader.ok('pc_read', read)).text.trim(), 'ilson-ready')
  await until(() => activity(f.home).rows.some(row =>
    row.agent === reader.agent && row.event === 'pc_read' && row.result === 'ok'))
  const digest = await reader.ok('pc_code', example('Summarize two files'))
  assert.deepEqual(digest.value, [11, 5])
  assert.deepEqual(digest.calls.map((r: { tool: string, code: string, count?: number }) => [r.tool, r.code, r.count]),
    [['pc_read', 'ok', 2]])
  const worker = reader.worker()!
  worker.child.kill()
  await worker.closed
  const recovered = await reader.ok('pc_code', example('Summarize two files', 1))
  assert.deepEqual(recovered.value.sizes, digest.value)
  assert.equal(recovered.value.state.restarted, true)
  await f.run('grant', 'end', c.connection, reader.agent)
  const [ended] = await f.list('grants')
  assert.equal(ended.ended, true)
  assert.equal(ended.reason, 'ended by owner')
  await reader.error('pc_read', read, 'denied')
  await f.run('revoke', c.connection)
  assert.equal((await f.list('connections'))[0].revoked, true)
})

test('agent guide: recover all pages of an exited check by operation ID', async t => {
  const f = await engine(t, { answerBytes: 1024, jobOutputBytes: 8192 })
  const c = await f.connect(['--commands', 'named'])
  await f.run('program', 'set', c.connection, 'project-check', '--', process.execPath, '-e',
    'setTimeout(() => process.stdout.write("단계".repeat(512) + "passed"), 150)')
  const builder = await c.add('builder7', ['--commands', 'named', '--program', 'project-check'])
  const start = await builder.ok('pc_exec', example('Collect a long job'))
  const query = example('Collect a long job', 1)
  let page = await builder.ok('pc_job', query)
  assert.equal(page.more, true)
  let output = ''
  for (;;) {
    assert.equal(page.job, start.job)
    assert.equal(page.status, 'exited')
    assert.equal(page.code, 0)
    assert.equal(page.outputTruncated, undefined)
    assert.ok(page.output.length > 0)
    output += page.output
    assert.equal(page.nextCursor, Buffer.byteLength(output))
    if (!page.more) break
    page = await builder.ok('pc_job', { ...query, cursor: page.nextCursor })
  }
  assert.equal(output, '단계'.repeat(512) + 'passed')
})

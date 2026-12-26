import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { prepare, registration } from '../../src/catalog.ts'
import { lookupLimits, lookupNote } from '../../src/worker/catalog-lookup.ts'
import { engine } from './fixture.ts'

test('pc_code guides cheap lookup and direct calls without growing tools/list', async t => {
  const f = await engine(t)
  const { tools } = await (await f.connect()).rpc('tools/list', {})
  const code = tools.find((tool: any) => tool.name === 'pc_code').description
  assert.match(code, /exact name and arguments\? Call it without a lookup/)
  assert.match(code, /findTools\("what",\{namespace,limit\}\).*listGroups\(\)/)
  assert.match(code, /Check each result\.error\?\.code before using it/)
  assert.match(code, /chain several steps in one request and return one filtered summary/)
  assert.match(code, /a\? for optional fields, a:enum or a:const for restricted values, \(a \| b\) for alternatives/)
  assert.match(code, /"check api\(name\)", await api\(name\) before calling/)
  // A retry keeps the op and arguments; nothing asks for a retry while access is blocked.
  const changing = tools.filter((t: any) => /withheld may hide effects/.test(t.description))
  assert.deepEqual(changing.map((t: any) => t.name).sort(), ['pc_code', 'pc_edit', 'pc_exec', 'pc_write'])
  for (const tool of changing) {
    assert.match(tool.description, /On retry, keep the same op and arguments even after access returns\./)
    assert.doesNotMatch(tool.description, /Always retry/)
  }
  // The whole compact tools/list result: 20,279 bytes before the lookup change, and about 1,450 for pc_view since.
  assert.ok(Buffer.byteLength(JSON.stringify({ tools })) <= 21800)
})

test('findTools and listGroups answer from granted catalogs only, without starting servers or inner calls', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const base = await c.rpc('tools/list', {})
  const root = join(f.root, 'skill packs')
  const refs = join(root, 'example', 'references')
  mkdirSync(refs, { recursive: true })
  writeFileSync(join(refs, 'tax.md'), 'Tax rule for the selected region.')
  writeFileSync(join(refs, 'unrelated.md'), 'Unrelated reference material.')
  writeFileSync(join(root, 'example', 'SKILL.md'), '---\ndescription: Prepare invoices. Private second sentence.\n---\nDetailed instructions\n')
  const cwd = join(f.root, 'stdio 한글')
  mkdirSync(cwd)
  const config = { mcp: [{ namespace: 'local', summary: 'Sample operations', command: process.execPath,
    args: [join(import.meta.dirname, '../mcp-stdio.fixture.mjs'), 'synthetic-stdio', 'ok'], cwd,
    tools: ['read-text', 'structured'] }], skills: [{ namespace: 'skills', root, skills: ['example'] }] }
  const { json, digest } = await prepare(config)
  const path = join(f.root, 'reviewed.json')
  writeFileSync(path, json)
  await f.run(...registration(c.connection, 'demo', path, digest))
  const granted = await c.add('reader', ['--catalog', 'demo'])
  const plain = await c.add('plain', [])
  assert.deepEqual(await c.rpc('tools/list', {}), base)
  const events = () => readFileSync(join(cwd, 'events.txt'), 'utf8').trim().split('\n').filter(s => s !== 'exit')
  const before = events()

  const { value, calls } = await granted.ok('pc_code', { script: `return {
    groups: await listGroups(),
    skill: await findTools("invoices", {namespace: "skills", limit: 1}),
    tool: await findTools("Fixed text", {namespace: "local", limit: 1}),
    all: await findTools({namespace: "local", limit: 1000}),
    overview: await api(),
  }` })
  assert.deepEqual(calls, [])
  assert.deepEqual(value.groups, { total: 2, groups: [
    { name: 'local', summary: 'Sample operations', tools: 2 },
    { name: 'skills', summary: 'Read approved skill instructions and resources as data.', tools: 1 }] })
  assert.equal(value.skill.length, 1)
  assert.equal(value.skill[0].name, 'mcp__skills__example')
  assert.match(value.skill[0].hint, /^Prepare invoices\. input \{/)
  assert.match(value.skill[0].hint, /SKILL\.md or \{path,version\}.*value\.text.*nextCursor/)
  assert.doesNotMatch(value.tool[0].hint, /SKILL\.md/)
  assert.deepEqual(value.tool.map((x: any) => x.name), ['mcp__local__read_text'])
  assert.deepEqual(value.all.map((x: any) => x.name).sort(), ['mcp__local__read_text', 'mcp__local__structured'])
  assert.ok(value.overview.endsWith(lookupNote))
  const lean = JSON.stringify([value.groups, value.skill, value.tool, value.all])
  assert.doesNotMatch(lean, /Detailed instructions|Private second|skill packs|stdio 한글|fixture\.mjs|inputSchema|\$defs/)
  assert.ok(Buffer.byteLength(lean) < 1000)
  assert.deepEqual(events(), before)

  // Use only the file index and one chosen resource. Nothing else enters the agent's reply.
  const detail = await granted.ok('pc_code', { script: `
    return [await api("mcp__skills__example"), await api("mcp__local__read_text")]
  ` })
  assert.deepEqual(detail.calls, [])
  assert.match(detail.value[0], /nextListCursor as cursor with list:true.*nextCursor.*fresh op per page/)
  assert.match(detail.value[0], /dependencies grant no permissions/)
  assert.doesNotMatch(detail.value[1], /SKILL\.md|nextListCursor/)
  assert.deepEqual(events(), before)

  const selected = await granted.ok('pc_code', { script: `
    const [hit] = await findTools("invoices", {namespace:"skills",limit:1})
    if (hit?.name !== "mcp__skills__example") return "missing"
    const read = tools[hit.name]
    const index = await read({op:"index", input:{list:true}})
    if (index.error) return index.error
    const {path,version} = index.value.files.find(f => f.path === "references/tax.md")
    const doc = await read({op:"tax", input:{path,version}})
    return doc.error ?? doc.value.text
  ` })
  assert.equal(selected.value, 'Tax rule for the selected region.')
  assert.doesNotMatch(JSON.stringify(selected), /Detailed instructions|Unrelated reference|unrelated\.md|version|SKILL\.md/)
  assert.deepEqual(events(), before)
  assert.deepEqual(await granted.ok('pc_code', { script: 'return 2 + 2' }), { calls: [], value: 4 })

  // The exact name from findTools is called directly; each result is checked.
  const call = await granted.ok('pc_code', { script:
    'const [hit]=await findTools("Fixed text",{namespace:"local",limit:1});' +
    'const r=await tools[hit.name]({op:"lookup-1",input:{label:"demo"}});return r.error??r.value' })
  assert.equal(call.value, 'value\ndemo')
  assert.equal(call.calls.length, 1)

  // An agent without the catalog sees no group, and naming one fails clearly.
  const bare = await plain.ok('pc_code', { script: 'return [await listGroups(), await api(), await findTools("read text",{namespace:"ilson",limit:1})]' })
  assert.deepEqual(bare.value[0], { total: 0, groups: [] })
  assert.ok(!bare.value[1].includes(lookupNote))
  assert.equal(bare.value[2][0].name, 'pc_read')
  assert.doesNotMatch(JSON.stringify(bare.value), /mcp__|Sample operations|invoices/)
  const refused = await plain.call('pc_code', { script: 'return await findTools("Fixed text",{namespace:"local"})' })
  assert.equal(refused.error.code, 'script_error')
  assert.match(refused.error.message, /No granted group "local"\. No catalog groups are granted\./)
  // A misplaced option fails in the script instead of searching every granted group.
  const widened = await granted.call('pc_code', { script: 'return await findTools("Fixed text","local")' })
  assert.equal(widened.error.code, 'script_error')
  assert.match(widened.error.message, /findTools\(\) options must be an object/)
  assert.ok(lookupLimits.findMax <= 20)
})

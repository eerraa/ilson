import assert from 'node:assert/strict'
import test from 'node:test'
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from '@earendil-works/pi-coding-agent'
import { piGuidance } from '../../src/harness/pi-guidance.ts'
import { schemas } from '../../src/worker/protocol.ts'

const rules = (name: string) => piGuidance(name).promptGuidelines.join('\n')

test('Ilson retains Pi file snippets and adapts the guidance to its own fields', () => {
  for (const create of [createReadToolDefinition, createEditToolDefinition, createWriteToolDefinition]) {
    const tool = create('/__metadata_test__')
    assert.equal(piGuidance('pc_' + tool.name).promptSnippet, tool.promptSnippet)
  }
  assert.match(rules('pc_read'), /Use pc_read to examine files[\s\S]*relative path.*nextCursor/)
  const edit = rules('pc_edit')
  assert.match(edit, /Use pc_edit for targeted changes\. Batch changes to one file/)
  assert.match(edit, /edits\[\]\.old\b.*non-overlapping/)
  assert.match(edit, /\bop\b.*\bbase\b.*edits\[\]\.new\b/)
  const write = rules('pc_write')
  assert.match(write, /Use pc_write.*new files.*complete rewrites.*append/)
  assert.match(write, /\bop\b.*content.*mode.*base for create.*base for replace or append/)
})

test('each registered tool has self-contained prompt text without local executors or unrelated tools', () => {
  for (const name of Object.keys(schemas)) {
    const meta = piGuidance(name)
    assert.deepEqual(Object.keys(meta).sort(), ['promptGuidelines', 'promptSnippet'])
    assert.ok(meta.promptGuidelines.length)
    const lines = [meta.promptSnippet, ...meta.promptGuidelines]
    assert.ok(lines.every(line => line.trim()))
    assert.equal(new Set(lines).size, lines.length)
    const text = lines.join('\n')
    assert.doesNotMatch(text, /\b(?:oldText|newText|cat|sed|bash|shell|powershell|use (?:read|write|edit))\b/i)
    for (const [tool] of text.matchAll(/\bpc_\w+\b/g)) assert.equal(tool, name)
  }
  assert.match(rules('pc_glob'), /files.*root-relative.*nextCursor/)
  assert.match(rules('pc_grep'), /literal:false.*matches.*incomplete.*nextCursor/)
  assert.match(rules('pc_code'), /error\?\.code/)
  assert.match(rules('pc_exec'), /program.*args.*op.*track/)
  assert.match(rules('pc_job'), /job or op.*nextCursor.*status.*code/)
})

test('unknown, unscoped and inherited names have no fallback', () => {
  for (const name of ['', 'read', 'bash', 'pc_shell', 'pc_read ', '__proto__', 'constructor'])
    assert.throws(() => piGuidance(name), /Unknown Ilson tool/)
})

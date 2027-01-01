import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The page's own function, without the page around it.
const source = readFileSync(new URL('../manager/web/activity.js', import.meta.url), 'utf8')
const part = source.slice(source.indexOf('const SETUP ='), source.indexOf('// A short command stands as it is'))
const { gist } = await import('data:text/javascript,' + encodeURIComponent(part))

test('a command is named by the first line that does something', () => {
  assert.equal(gist('$OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n[Console]::OutputEncoding = $OutputEncoding\nnode --test'), 'node --test')
  assert.equal(gist("$ErrorActionPreference = 'Stop'; git status"), 'git status')
  assert.equal(gist('# list the files\nls -la\npwd'), 'ls -la')
  assert.equal(gist('set -euo pipefail\nnpm test'), 'npm test')
  assert.equal(gist("Set-Location -LiteralPath 'D:\\a'\ngit status"), 'git status')
  assert.equal(gist('cd app && npm test'), 'npm test')
  assert.equal(gist("if ((Get-Location).Path -ine 'D:\\a') { throw 'wrong folder' }\nnode a.mjs"), 'node a.mjs')
  assert.equal(gist('if ($LASTEXITCODE -eq 0) { git status; if ($x) { exit 1 } }\npwd'), 'if ($LASTEXITCODE -eq 0) { git status; if ($x) { exit 1 } }')
  // A script handed over as text: the program that gets it, or its first line when the end was cut off.
  assert.equal(gist("@'\nimport a from 'a'\n'@ | node --input-type=module -"), 'node --input-type=module -')
  assert.equal(gist("@'\nimport a from 'a'\nconst b = 1"), "import a from 'a'")
  // Nothing but preparation, and ordinary commands, stand as they are.
  assert.equal(gist('$ErrorActionPreference = "Stop"'), '$ErrorActionPreference = "Stop"')
  assert.equal(gist('cd app'), 'cd app')
  assert.equal(gist('Set-Content a.txt b; Get-Content a.txt'), 'Set-Content a.txt b; Get-Content a.txt')
})

// Link the browser entry and its dependency graph without evaluating DOM code.
// Run with the same Node as the portable app and --experimental-vm-modules.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SourceTextModule } from 'node:vm'

const web = process.argv[2]
const modules = new Map()
function load(name) {
  assert.match(name, /^\.\/[a-z0-9_-]+\.js$/i)
  if (!modules.has(name)) {
    const source = readFileSync(join(web,name),'utf8')
    modules.set(name,new SourceTextModule(source,{identifier:name}))
  }
  return modules.get(name)
}
await load('./app.js').link(load)
console.log('PASS linked',modules.size,'manager modules')

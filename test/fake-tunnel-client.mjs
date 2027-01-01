// Stands in for OpenAI's tunnel client in tests: node fake-tunnel-client.mjs <folder> run <arguments>. It notes how it was
// started, answers the health question with what <folder>/health.json holds, ends when <folder>/crash appears
// and leaves the question unanswered while <folder>/hang is there.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
const [folder, ...args] = process.argv.slice(2)
const option = name => args[args.indexOf('--' + name) + 1]
appendFileSync(join(folder, 'starts.jsonl'), JSON.stringify({ pid:process.pid, args, env:process.env, tunnel:option('control-plane.tunnel-id'),
  url:option('mcp.server-url').match(/^url=(.*),channel=main$/)[1] }) + '\n')
const health = createServer((req, res) => existsSync(join(folder, 'hang')) || res.end(req.url === '/health/control-plane' ? readFileSync(join(folder, 'health.json')) : '{}'))
health.listen(0, '127.0.0.1', () => writeFileSync(option('health.url-file'), 'http://127.0.0.1:' + health.address().port))
setInterval(() => {
  if (!existsSync(join(folder, 'crash'))) return
  rmSync(join(folder, 'crash'))
  process.exit(3)
}, 20)

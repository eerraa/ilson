// Stands in for tailscale.exe in tests: node fake-tailscale.mjs <state.json> <arguments>. It answers as version 1.106 does,
// keeps its configuration in the state file and notes every command. Anything Ilson must never run ends with code 99.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const [file, ...args] = process.argv.slice(2)
const state = JSON.parse(readFileSync(file, 'utf8')), command = args.join(' ')
appendFileSync(file + '.log', command + '\n')
const save = () => writeFileSync(file, JSON.stringify(state))
const print = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
const end = (text, code = 1) => { process.stderr.write(text + '\n'); process.exit(code) }
const hang = () => setInterval(() => {}, 1000)
const host = state.status?.Self?.DNSName?.replace(/\.$/, '') + ':443'

if (state.hang && command.startsWith(state.hang)) hang()
else if (state.stopped) end('failed to connect to local Tailscale service; is Tailscale running?')
else if (command === 'status --json') print(state.answer ?? state.status)
else if (command === 'serve status --json') {
  print(state.serveAnswer ?? state.serve)
  // Another program changes the configuration right after this answer.
  if (state.afterwards) { state.serve = state.afterwards; delete state.afterwards; save() }
}
else if (command === 'funnel --https=443 off') {
  if (!state.serve?.Web?.[host]) end('error: failed to remove web serve: handler does not exist')
  delete state.serve.TCP['443']
  for (const part of ['Web', 'AllowFunnel']) for (const key of Object.keys(state.serve[part])) if (key.endsWith(':443')) delete state.serve[part][key]
  save()
} else if (/^funnel --bg --https=443 http:\/\/127\.0\.0\.1:\d+$/.test(command)) {
  if (state.refuse) end(state.refuse)
  if (!('funnel' in state.status.Self.CapMap)) {
    print('\nFunnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=example\n\n')
    hang()
  } else {
    state.serve = { ...state.serve }
    for (const part of ['TCP', 'Web', 'AllowFunnel']) state.serve[part] ??= {}
    state.serve.TCP['443'] = { HTTPS: true }
    state.serve.Web[host] = { Handlers: { ...state.serve.Web[host]?.Handlers, '/': { Proxy: args[3] } } }
    state.serve.AllowFunnel[host] = true
    save()
    print('Available on the internet:\n')
  }
} else { appendFileSync(file + '.log', 'FORBIDDEN\n'); end('forbidden: ' + command, 99) }

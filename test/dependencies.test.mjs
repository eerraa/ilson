import assert from 'node:assert/strict'
import { dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { API } from 'typescript/unstable/sync'
import { SyntaxKind as K } from 'typescript/unstable/ast'

const root = resolve(import.meta.dirname, '../src')
const name = path => relative(root, path).split(sep).join('/')
// Root modules are shared by default. Only application entry points wire the two sides.
const entry = new Set(['cli', 'host-child', 'router', 'register-work', 'grant-stop', 'managed-pi-dot', 'managed-pi-host',
  'pi-profile', 'codex-guidance', 'managed-dot-reads', 'pi-task', 'verifier', 'verifier-ipc',
  'guidance-cli', 'catalog', 'connection-management', 'connection-preferences',
  'catalog-management', 'grant-management', 'web-manager'].map(n => n + '.ts'))

function layer(file) {
  if (entry.has(file)) return 'entry'
  if (file.startsWith('harness/transports/')) return 'transport'
  if (file.startsWith('harness/')) return 'harness'
  if (file.startsWith('guidance/')) return 'guidance'
  if (file.startsWith('runtime/')) return 'runtime'
  return 'core'
}

function allowed(from, to) {
  const source = layer(from), target = layer(to)
  if (source === target || source === 'entry' || target === 'core') return true
  if (source === 'harness' && target === 'guidance') return true
  if (source === 'harness' && target === 'transport')
    return from === 'harness/pi-task.ts' || from === 'harness/managed-pi-host.ts'
  // The adapters use the bridge contract, canonical hashing and the authorized local read channel.
  return source === 'transport' && ['harness/pi-bridge.ts', 'harness/managed-records.ts', 'harness/managed-pi-rpc.ts'].includes(to)
}

test('core, connector runtime and task harness respect dependency direction', () => {
  const api = new API()
  try {
    const project = api.updateSnapshot({ openProjects: [join(root, '../tsconfig.json')] }).getProjects()[0]
    const errors = []
    for (const file of project.rootFiles) {
      const from = name(file)
      if (from.startsWith('../')) continue
      function check(spec) {
        const path = spec?.text
        if (!path || ![K.StringLiteral, K.NoSubstitutionTemplateLiteral].includes(spec.kind)) {
          errors.push(from + ' uses a computed module path')
          return
        }
        if (path.startsWith('.')) {
          const to = name(resolve(dirname(file), path))
          if (!allowed(from, to)) errors.push(from + ' -> ' + to)
        } else if (/^@earendil-works\/pi-(ai|coding-agent)$/.test(path) &&
                   !['harness', 'transport'].includes(layer(from))) errors.push(from + ' -> ' + path)
      }
      function visit(node) {
        if (node.moduleSpecifier) check(node.moduleSpecifier)
        if (node.kind === K.ImportType) check(node.argument.literal)
        if (node.kind === K.CallExpression && (node.expression.kind === K.ImportKeyword || node.expression.text === 'require'))
          check(node.arguments[0])
        node.forEachChild(visit)
      }
      visit(project.program.getSourceFile(file))
    }
    assert.deepEqual(errors, [])
  } finally { api.close() }
})

// node research/analyse.mjs
// Recomputes the comparisons quoted in the research pages from data/runs.csv. No packages, no network, a few seconds.
//
// Loss of a result, lower is better: coding = share of the hidden checks that fail, assemblies = 1 - score, castings = 0 (accepted) or 1.
// A result counts as better or worse only by its loss. Assembly scores within 0.01 of each other count as equal, because a shift that small
// can come from where a part falls on the scorer's voxel grid.
// p comes from a sign-flip test over pairs: how often a lead at least this large appears when the two sides of each pair are swapped at random.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const cells = line => [...line.matchAll(/(?:"((?:[^"]|"")*)"|([^,]*))(?:,|$)/g)].map(m => m[1]?.replaceAll('""', '"') ?? m[2])
const [heads, ...lines] = readFileSync(join(import.meta.dirname, 'data/runs.csv'), 'utf8').trim().split(/\r?\n/).map(cells)
const rows = lines.map(l => Object.fromEntries(heads.map((h, i) => [h, l[i]]))).filter(r => r.loss !== '').map(r => ({ ...r, loss: +r.loss, seconds: +r.seconds }))
const group = r => r.set.startsWith('BenchCAD') ? 'assembly' : r.set === 'CADAgentBench' ? 'casting' : 'coding'
const mean = a => a.reduce((x, y) => x + y, 0) / a.length, pct = x => (100 * x).toFixed(1) + '%'
const side = (g, from, to) => { const d = from - to, same = g === 'assembly' ? 0.0100001 : 1e-6; return d > same ? 1 : d < -same ? -1 : 0 }
let seed = 1224
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648

// pairs: [[group, loss before, loss after], ...]
function compare(name, pairs) {
  const d = pairs.map(p => side(...p)), lead = Math.abs(mean(d))
  let hits = 0
  for (let i = 0; i < 20000; i++) if (Math.abs(mean(d.map(x => random() < 0.5 ? x : -x))) >= lead - 1e-12) hits++
  const groups = [...new Set(pairs.map(p => p[0]))].map(g => pairs.filter(p => p[0] === g)).map(l => [mean(l.map(p => p[1])), mean(l.map(p => p[2]))]).filter(([a]) => a > 0)
  console.log(`${name.padEnd(58)} ${String(pairs.length).padStart(3)} pairs  better ${String(d.filter(x => x > 0).length).padStart(2)}  worse ${String(d.filter(x => x < 0).length).padStart(2)}  p ${(hits / 20000).toFixed(3)}  loss removed ${pct(mean(groups.map(([a, b]) => (a - b) / a)))}`)
}
const key = r => [r.set, r.task, r.batch, r.effort, r.sample].join('/')
const by = step => new Map(rows.filter(r => r.step === step && r.worker.startsWith('ChatGPT')).map(r => [key(r), r]))
const first = by('first'), same = by('same-worker-looks-again'), fresh = by('new-worker-takes-over')
const pair = (from, to, keep = () => true) => [...to].filter(([k, r]) => from.has(k) && keep(r)).map(([k, r]) => [group(r), from.get(k).loss, r.loss])
const early = r => r.batch === 'dt'

console.log('1. Who should look at a finished result? Dot workers, gpt-6.2-astra at high effort\n')
compare('same worker looks again, against its first result', pair(first, same, early))
compare('a new worker takes over, against the first result', pair(first, fresh, early))
compare('a new worker, against the same worker', pair(same, fresh, early))
const drawings = r => early(r) && group(r) !== 'coding', code = r => early(r) && group(r) === 'coding'
compare('  only 3D from drawings: new worker against the same worker', pair(same, fresh, drawings))
compare('  only coding: new worker against the same worker', pair(same, fresh, code))

console.log('\n2. Does another handover help? Every step is one more new worker\n')
const steps = ['first', 'new-worker-takes-over', 'new-worker-takes-over-2', 'new-worker-takes-over-3', 'new-worker-takes-over-4', 'new-worker-takes-over-5'].map(by)
for (const [k, r] of steps[2]) if (early(r)) console.log(' ', `${r.set === 'BenchCAD 2.1 sample' ? 'BenchCAD' : r.set} ${r.task}`.padEnd(52), steps.map(s => s.get(k)).map(x => !x ? '' : x.score !== '' ? (+x.score).toFixed(3) : x.checks_total ? `${x.checks_missed}/${x.checks_total}` : x.passed).map(x => x.padStart(8)).join(''))

console.log('\n3. Coding from a specification: hidden checks missed by the first result, Dot workers\n')
const coding = rows.filter(r => r.set === 'Zero2Repo' && r.worker.startsWith('ChatGPT') && r.step === 'first' && /^(p[0-5]|dm)$/.test(r.batch))
const kinds = [['request only, high', ['p0', 'dm']], ['guide-g11, high', ['p3', 'p4']], ['request only, max', ['p2']], ['guide-g11, max', ['p5']]]
console.log(' '.repeat(8) + kinds.map(k => k[0].padStart(22)).join(''))
for (const t of [...new Set(coding.map(r => r.task))].sort()) console.log(('  ' + t).padEnd(8) + kinds.map(([, b]) => coding.filter(r => r.task === t && b.includes(r.batch)).map(r => `${r.checks_missed}/${r.checks_total}${r.status === 'completed' ? '' : '*'}`).join(' ').padStart(22)).join(''))
console.log('  * the worker stopped before it reported; the state it left was graded')

console.log('\n4. 3D at max effort with a picture tool\n')
const max = [...first].filter(([, r]) => r.batch === 'n2'), high = [...first].filter(([, r]) => r.batch === 'dt')
for (const [k, r] of max) { const h = high.filter(([, x]) => x.task === r.task).map(([, x]) => x), after = fresh.get(k), show = x => !x ? '-' : group(x) === 'casting' ? (x.passed === 'yes' ? 'accepted' : 'rejected') : (+x.score).toFixed(3)
  console.log(' ', r.task.padEnd(40), 'high', (h.map(show).join(' ') || '-').padEnd(9), ' max', show(r).padEnd(9), `${r.seconds} s`.padEnd(7), ' new worker', show(after)) }
compare('\na new worker takes over, max effort', pair(first, fresh, r => r.batch === 'n2'))

console.log('\n5. The same model on this PC: Codex CLI with only Ilson\'s tools, gpt-6.2-astra at high effort\n')
const local = step => new Map(rows.filter(r => r.step === step && r.worker === 'Codex CLI model + Ilson tools' && r.set !== 'Ilson small tasks').map(r => [key(r), r])), start = local('first')
for (const [name, step] of [['told only to go on if something is left', 'same-worker-told-to-continue'], ['same worker looks again', 'same-worker-looks-again'], ['a new reviewer reports, the first worker fixes', 'new-reviewer-reports-first-worker-fixes'], ['a new worker takes over', 'new-worker-takes-over']]) compare(name, pair(start, local(step)))

console.log('\n6. Four small tasks with hidden project rules: runs without a single fault\n')
const small = rows.filter(r => r.set === 'Ilson small tasks' && r.step === 'first'), conditions = [...new Set(small.map(r => r.condition))].sort()
console.log(' '.repeat(18) + conditions.map(c => c.padStart(16)).join(''))
for (const t of [...new Set(small.map(r => r.task))]) console.log(('  ' + t).padEnd(18) + conditions.map(c => small.filter(r => r.task === t && r.condition === c)).map(l => (l.length ? `${l.filter(r => r.passed === 'yes').length} of ${l.length}` : '').padStart(16)).join(''))

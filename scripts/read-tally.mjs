// node scripts/read-tally.mjs <from-UTC> [until-UTC]  (inclusive start, exclusive end)
// Local, read-only. Never open the paths in the log or print identifiers, arguments or errors.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homePath } from '../src/home.ts'

const folders = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(dir, d.name)) : []
// One name for all spellings of a path. A relative path means another file under another grant.
const spelled = (path, agent) => typeof path !== 'string' ? path :
  (/^[a-z]:/i.test(path) ? '' : agent + '|') + path.replaceAll('/', '\\').toLowerCase()

export function readTally(home, from, until = Infinity) {
  const rows = []
  let skipped = 0, lostRows = 0
  for (const connection of folders(join(home, 'agents'))) for (const agent of folders(connection)) {
    // On a millisecond tie a write comes first, else the stable sort keeps the append order, including across rotation.
    for (const suffix of ['.2', '.1', '']) {
      const path = join(agent, 'log.jsonl' + suffix)
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue
      const lines = readFileSync(path, 'utf8').split('\n')
      if (lines.pop()) skipped++ // A final record may still be in progress.
      for (const line of lines) {
        let row
        try { row = JSON.parse(line) } catch { skipped++; continue }
        const at = Date.parse(row?.time)
        if (!Number.isFinite(at)) { skipped++; continue }
        if (at < from || at >= until) continue
        if (Number.isSafeInteger(row.lostRows)) lostRows += row.lostRows
        if (!row.tool) continue
        const { tool, code, path, file, limit, next, durationMs } = row
        // Without session metadata a window mark can still distinguish workers sharing one grant.
        const who = JSON.stringify([row.connection, row.caller ?? null, row.caller ? null : row.mark ?? row.agent])
        rows.push({ at, start: at - durationMs, who, tool, code, path: spelled(path, row.agent), file, limit, next })
      }
    }
  }
  return { ...count(rows.sort((a, b) => a.at - b.at || Number(b.file?.kind === 'write') - Number(a.file?.kind === 'write'))), skipped, lostRows }
}

function measured(row) {
  const f = row?.file
  return row?.code === 'ok' && f?.kind === 'page' && f.key && f.revision && ['end', 'lines', 'bytes'].includes(f.stop) &&
    Number.isFinite(row.start) && Number.isSafeInteger(f.bytes) && Number.isSafeInteger(f.startByte) &&
    Number.isSafeInteger(f.endByte) && 0 <= f.startByte && f.startByte <= f.endByte && f.endByte <= f.bytes
}

// A line page can end exactly where the caller asked. A byte cut can also
// happen at a newline, so neither partialLine nor a cursor alone is enough.
function stopOf({ file, limit }) {
  if (file.stop === 'lines' && file.lines === limit) return 'requested'
  return file.stop
}

function cause(before, now) {
  const write = now.write
  const a = before.file, b = now.file
  // A shell, an editor or a missing log can change a file too. Credit a
  // writer only for a publication of the version actually read.
  if (write && (a.revision === b.revision ? write.start > before.at : write.at >= before.start))
    return write.who === now.who ? 'afterOwnEdit' : 'afterAnotherChange'
  if (a.revision !== b.revision) return 'unattributedChange'
  if (a.startByte === b.startByte && a.endByte === b.endByte) return 'sameRange'
  const stop = stopOf(before)
  if (now.start >= before.at && b.startByte === a.endByte && (stop === 'bytes' || stop === 'lines'))
    return 'firstAnswerCut'
  return 'otherRange'
}

function count(rows) {
  const actors = new Map(), writes = new Map()
  const totals = { calls: rows.length, reads: 0, samePath: 0, uninterrupted: 0, folders: 0,
    failedReads: 0, unmeasured: 0, fileReads: 0, fileRepeats: 0 }
  const causes = { otherRange: 0, afterOwnEdit: 0, afterAnotherChange: 0, sameRange: 0, firstAnswerCut: 0, unattributedChange: 0 }
  const uninterruptedCauses = { ...causes }
  const firstStop = { end: 0, requested: 0, lines: 0, bytes: 0 }
  const cutContinuations = { bytes: 0, lines: 0, cursor: 0, within10s: 0, partialLine: 0, defaultLinesWithinBudget: 0 }
  const sameRange = { within10s: 0, numberingChanged: 0 }
  const gap = { overlap: 0, under1s: 0, under10s: 0, under1min: 0, under5min: 0, longer: 0 }
  const intervening = { none: 0, oneToFour: 0, fiveTo24: 0, more: 0 }
  const bySize = { under4KiB: 0, under16KiB: 0, under48KiB: 0, under96KiB: 0, larger: 0 }
  for (const row of rows) {
    const { who, file, path, tool, code } = row
    if (!actors.has(who)) actors.set(who, { calls: 0, paths: new Map(), pages: new Map(), cuts: new Map() })
    const actor = actors.get(who)
    // A script's own row comes after the calls inside it and is no call between two of them.
    row.index = tool === 'pc_code' ? actor.calls : actor.calls++
    if (tool !== 'pc_read') {
      if (actor.paths.has(path)) actor.paths.set(path, null)
      if ((tool === 'pc_write' || tool === 'pc_edit') && code === 'ok' && file?.kind === 'write')
        writes.set(file.key + file.revision, row)
      continue
    }
    // Keep both path-based denominators separate from successful file pages.
    totals.reads++
    const previousPath = actor.paths.get(path)
    if (typeof path === 'string') {
      if (actor.paths.has(path)) totals.samePath++
      if (previousPath) totals.uninterrupted++
      actor.paths.set(path, row)
    }
    if (code !== 'ok') { totals.failedReads++; continue }
    if (file?.kind === 'folder') { totals.folders++; continue }
    if (!measured(row)) { totals.unmeasured++; continue }
    totals.fileReads++
    row.write = writes.get(file.key + file.revision)
    // Reads at the same time can end in any order, so a continuation belongs to the page it goes on from, not to the last one.
    const joint = file.key + file.revision + ':' + file.startByte, cut = actor.cuts.get(joint)
    const goesOn = cut && row.start >= cut.at
    if (goesOn) actor.cuts.delete(joint)
    const before = goesOn ? cut : actor.pages.get(file.key)
    actor.pages.set(file.key, row)
    if (['bytes', 'lines'].includes(stopOf(row))) actor.cuts.set(file.key + file.revision + ':' + file.endByte, row)
    if (!before) continue
    totals.fileRepeats++
    const ms = row.start - before.at, calls = row.index - before.index - 1, bytes = before.file.bytes
    gap[ms < 0 ? 'overlap' : ms < 1000 ? 'under1s' : ms < 10000 ? 'under10s' :
      ms < 60000 ? 'under1min' : ms < 300000 ? 'under5min' : 'longer']++
    intervening[!calls ? 'none' : calls < 5 ? 'oneToFour' : calls < 25 ? 'fiveTo24' : 'more']++
    bySize[bytes < 4096 ? 'under4KiB' : bytes < 16384 ? 'under16KiB' : bytes < 49152 ? 'under48KiB' :
      bytes < 98304 ? 'under96KiB' : 'larger']++
    const stop = stopOf(before), why = cause(before, row)
    firstStop[stop]++
    causes[why]++
    if (previousPath === before || goesOn && previousPath?.file?.key === file.key) uninterruptedCauses[why]++
    else if (measured(previousPath) && previousPath.file.key === file.key) uninterruptedCauses[cause(previousPath, row)]++
    if (why === 'sameRange') {
      if (ms >= 0 && ms < 10000) sameRange.within10s++
      if (!!file.numbered !== !!before.file.numbered) sameRange.numberingChanged++
    }
    if (why === 'firstAnswerCut') {
      cutContinuations[stop]++
      if (row.next) cutContinuations.cursor++
      if (ms < 10000) cutContinuations.within10s++
      if (before.file.partialLine) cutContinuations.partialLine++
      // Upper bound only. Escaping, labels and the result envelope still cost bytes.
      if (stop === 'lines' && before.limit === undefined && bytes - before.file.startByte <= before.file.answerBytes)
        cutContinuations.defaultLinesWithinBudget++
    }
  }
  return { ...totals, causes, uninterruptedCauses, firstStop, cutContinuations, sameRange, bySize, gap, intervening }
}

if (import.meta.main) {
  const [from, until, extra] = process.argv.slice(2)
  const utc = value => value?.endsWith('Z') ? Date.parse(value) : NaN
  const start = utc(from), end = until === undefined ? Infinity : utc(until)
  if (!(start < end) || extra !== undefined) {
    console.error('Usage: node scripts/read-tally.mjs <from-UTC-ISO> [until-UTC-ISO]')
    process.exitCode = 1
  } else try {
    console.log(JSON.stringify(readTally(homePath(), start, end), null, 2))
  } catch {
    console.error('Could not read the agent logs.')
    process.exitCode = 1
  }
}

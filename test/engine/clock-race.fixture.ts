// Another process that advances one grant's clock the way the router does: a
// permission check in a write transaction, which records the current wall time.
//   hold <connection> <agent> <ms>         take the write lock, print "locked", wait, record, commit
//   signal <connection> <agent> <go> <done> wait for the go file, then record and commit, then write done
import { existsSync, writeFileSync } from 'node:fs'
import { checkPermission } from '../../src/grants.ts'
import { openDatabase, stopCount } from '../../src/state.ts'

const [mode, connection, agent, a, b] = process.argv.slice(2) as [string, string, string, string, string]
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const db = openDatabase()
function record() {
  const wall = Date.now()
  if (!checkPermission(db, connection, agent, wall, stopCount(db))) throw Error('grant not live in the holder')
  return wall
}
try {
  if (mode === 'hold') {
    db.exec('BEGIN IMMEDIATE')
    process.stdout.write('locked\n')
    pause(Number(a))
    const wall = record()
    db.exec('COMMIT')
    process.stdout.write('wall ' + wall + '\n')
  } else {
    const until = Date.now() + 10000
    while (!existsSync(a)) {
      if (Date.now() > until) throw Error('no go signal')
      pause(1)
    }
    // Strictly later than the time the reader took before signalling.
    pause(3)
    db.exec('BEGIN IMMEDIATE')
    const wall = record()
    db.exec('COMMIT')
    writeFileSync(b, String(wall))
  }
} finally { db.close() }

// The programs a Madang PC host runs in the Ilson installation its owner pinned. One mode per process:
//   node --import <Madang's guard> src/host-child.ts verifier|redrain|pi
// Madang only starts this file, so the calls below are type-checked and tested here. Input is JSON on
// stdin and output is JSON lines on stdout. The modes, their input, lines and exit codes are the
// contract with every Madang that starts them: add a mode instead of changing one.
import { createInterface } from 'node:readline'
import { readJsonInput } from './management-input.ts'

const inputLimit = 65536

// Node turns a delay above 2^31-1 ms into 1 ms. Recheck the remaining time before
// arming the final interval so a valid long deadline neither cancels early nor wraps.
function armDeadline(deadline: number, abort: AbortController) {
  const maxDelay = 2 ** 31 - 1
  let timer: NodeJS.Timeout
  function arm() {
    const left = deadline - Date.now()
    timer = left > maxDelay ? setTimeout(arm, maxDelay) : setTimeout(() => abort.abort(), Math.max(1, left))
  }
  arm()
  return () => clearTimeout(timer)
}

// The verifier's owner-only pipe client. It needs the same pinned Node, environment and timeout as the CLI.
async function verifier() {
  const { hostVerifierRequest } = await import('./verifier-ipc.ts')
  try { console.log(JSON.stringify(await hostVerifierRequest(await readJsonInput(inputLimit) as never))) }
  catch (error) { console.log(JSON.stringify({ ok: false, code: (error as Error).message })) }
}

// Recheck only an already permanently ended grant, never initiate a stop from server input.
// The connection and agent stay off the command line. Any refusal ends with exit code 1.
async function redrain() {
  const { openManagement, checkManagement } = await import('./management-state.ts')
  const { readGrantStopStatus, grantStop } = await import('./grant-stop.ts')
  const { connection, agent } = await readJsonInput(inputLimit) as { connection: string, agent: string }
  const db = openManagement(true, 'unavailable')
  try {
    checkManagement(db, 'unavailable')
    const stop = readGrantStopStatus(db, connection, agent, Date.now())
    if (stop?.ended !== true) throw Error()
    const { ended, drained } = JSON.parse(await grantStop(db, [connection, agent, '--json'], Date.now))
    console.log(JSON.stringify({ ok: true, ended, drained }))
  } finally { db.close() }
}

// One managed Pi session. The first stdin line is the input and stdin stays open as a parent-liveness
// signal: EOF, including from a crashed host, stops the SDK. Only public progress and the final
// envelope leave on stdout. Anything else exits 1.
async function session() {
  const { runManagedHost } = await import('./managed-pi-host.ts')
  const abort = new AbortController()
  const reader = createInterface({ input: process.stdin })
  reader.once('close', () => abort.abort())
  const send = (data: unknown) => process.stdout.write(JSON.stringify(data) + '\n')
  try {
    const first = await reader[Symbol.asyncIterator]().next()
    const input = JSON.parse(first.value as string)
    const clearDeadline = armDeadline(input.deadline, abort)
    try { send(await runManagedHost(input, abort.signal, note => send({ note }))) }
    finally { clearDeadline() }
  } catch { process.exitCode = 1 }
  finally {
    reader.close()
    process.stdin.destroy()
  }
}

async function hostChild(mode: string | undefined) {
  switch (mode) {
    case 'verifier': return verifier()
    case 'redrain': return redrain()
    case 'pi': return session()
    default: throw new Error('Expected verifier, redrain or pi')
  }
}

if (import.meta.main) await hostChild(process.argv[2])

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { agentPattern, binding, ceilingFolder, checkedPath, checkPermission, connectionPattern, isInterpreter, journalFolder, recordClock } from '../grants.ts'
import { hostVerifier, isHostVerifier, verifierKey } from '../core/grant-life.ts'
import { display } from '../inventory.ts'
import { currentGeneration, detachVerifierInTx, hasTable } from './managed-store.ts'
import { canonical, ManagedError, parse, reject } from './managed-records.ts'
import { config, hash, homePath, stopCount, timeOf, transaction, type Ceiling, type Clock } from '../state.ts'
import { Journal } from '../worker/journal.ts'
import { windowsOperation } from '../worker/mcp-http.ts'
import { hello } from '../worker/protocol.ts'
import { checkCopyLocation } from './verifier-copy.ts'

const agent = z.string().regex(agentPattern)
const connection = z.string().regex(connectionPattern)
const identity = { verifierConnection: connection, verifierAgent: agent }
const init = z.strictObject({
  label: z.string().refine(v => display(v) === v && v !== '—'),
  folders: z.array(z.string()).min(1).max(64), verifierAgent: agent,
  commands: z.enum(['named','all']), programs: hello.shape.programs.default([]),
  hours: z.number().positive().max(72).default(24),
})
const lookup = z.strictObject({ ...identity, connection: connection.optional(), workerAgent: agent.optional(),
  copyRoot: z.string().min(1).max(32767).optional() })
const keyFile = (id: string) => join(homePath(), 'agents', id, 'verifier.dpapi')
const installation = resolve(import.meta.dirname, '../..')

export function resolveVerifierJournalPath(home: string, id: string, name: string, generation: string) {
  if (!connectionPattern.test(id) || !agentPattern.test(name)) reject('invalid_input')
  const dir = join(home, 'agents', id, name)
  if (/^policy:[a-zA-Z0-9_-]+$/.test(generation)) return join(dir, 'policy-' + generation.slice(7), 'journal.db')
  const edition = Number(generation.slice(7))
  if (!Number.isSafeInteger(edition) || edition < 0 || generation !== 'legacy:' + edition) reject('generation_mismatch')
  return join(journalFolder(dir, edition), 'journal.db')
}

export function verifierConfig(db: DatabaseSync, id: string, name: string, now: number, settings = config(undefined, false)) {
  if (!hostVerifier(db, id)) reject('verifier_connection_not_host_only')
  if (!intactCredential(db, id)) reject('verifier_credential_unavailable')
  const grant = checkPermission(db, id, name, now, stopCount(db), true)
  if (!grant || grant.commands === 'none') reject('verifier_grant_inactive')
  if (grant.policyEpoch) reject('policy_mode_unsupported')
  const stateDir = dirname(resolveVerifierJournalPath(homePath(), id, name, 'legacy:' + grant.edition))
  return parse(hello, { ...grant, t: 'hello', stateDir, incarnation: 'verifier', mark: 'verifier',
    launcher: join(installation, 'bin', 'launcher.exe'), identityEnv: { ILSON_AGENT: id + '/' + name },
    limits: settings.limits, shells: settings.shells, stripEnv: settings.stripEnv })
}

// Only a DPAPI CurrentUser blob is kept on disk. No client secret, refresh
// token or private signing key is returned to a CLI, router, or worker.
function encryptedKey(id: string) {
  const path = keyFile(id)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) reject('verifier_credential_unavailable')
  return readFileSync(path, 'utf8')
}
function intactCredential(db: DatabaseSync, id: string) {
  const client = db.prepare('SELECT client FROM connections WHERE id=?').get(id)?.client
  try { return client === hash(encryptedKey(id)) }
  catch (e) {
    if (e instanceof ManagedError || (e as NodeJS.ErrnoException).code === 'ENOENT') return false
    // A transient I/O failure must stop this request without retiring the grant.
    throw e
  }
}

// A lost credential may be the first indication of disconnection after
// matched=true. Keep the pending lock until the server confirms cancellation.
export function reconcileVerifierCredentials(db: DatabaseSync, now: number) {
  if (!hasTable(db,'managed_bindings')) return
  const rows = db.prepare(`SELECT DISTINCT c.id FROM managed_bindings b
    JOIN connections c ON c.id=b.verifier_connection JOIN clients k ON k.id=c.client
    WHERE b.status NOT IN ('completed','revoked') AND k.redirects='[]' AND k.name='Local verifier'`).all()
  for (const { id } of rows) {
    if (typeof id !== 'string' || !connectionPattern.test(id) || intactCredential(db,id)) continue
    transaction(db, () => {
      if (!intactCredential(db,id)) detachVerifierInTx(db,id,now)
    })
  }
}
function credential(id: string) {
  const der = windowsOperation('unprotect', encryptedKey(id))
  return createPrivateKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'pkcs8' })
}

// A new connection and grant: their clock starts here, so no other record can be newer.
export function initHostVerifier(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const now = timeOf(clock)
  const input = parse(init, data)
  const { label, verifierAgent: name, commands, programs } = input
  const id = randomUUID()
  const expiresAt = now + Math.floor(input.hours * 3600000)
  if (expiresAt <= now || (commands === 'named') !== !!programs.length ||
      new Set(programs.map(p => p.name)).size !== programs.length) reject('invalid_input')
  const keys = generateKeyPairSync('ed25519')
  const verifier = hash(keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'))
  let written = false
  try {
    const blob = windowsOperation('protect', keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'))
    // The opaque local client id also pins the stored ciphertext without
    // requiring a PowerShell process on the router's dispatch path.
    const client = hash(blob)
    const agents = join(homePath(), 'agents')
    mkdirSync(agents, { recursive: true })
    if (!lstatSync(agents).isDirectory() || realpathSync.native(agents) !== join(realpathSync.native(homePath()), 'agents'))
      reject('verifier_credential_unavailable')
    mkdirSync(dirname(keyFile(id)))
    writeFileSync(keyFile(id), blob, { flag: 'wx', mode: 0o600, flush: true })
    written = true
    if (!createPublicKey(credential(id)).equals(keys.publicKey)) reject('verifier_credential_unavailable')
    const activate = () => {
      if (db.prepare('SELECT 1 FROM connections WHERE label=? AND NOT revoked').get(label)) reject('duplicate_label')
      let folders
      try { folders = input.folders.map(path => ceilingFolder(db, path, installation)) }
      catch { reject('protected_folder') }
      const root = folders[0]!
      const ceiling: Ceiling = { folders, write: commands === 'all', commands, programs: [] }
      db.prepare("INSERT INTO clients (id,name,redirects,method,secret_hash) VALUES (?,?,'[]','client_secret_basic',?)").run(client, 'Local verifier', verifier)
      db.prepare('INSERT INTO connections (id,client,label,ceiling,activated) VALUES (?,?,?,?,1)')
        .run(id, client, label, JSON.stringify(ceiling))
      db.prepare('INSERT INTO flags VALUES (?)').run(verifierKey(id))
      for (const entry of programs) {
        if (entry.name.startsWith('catalog-') || !/\.exe$/i.test(entry.path))
          reject('invalid_program')
        try {
          const path = checkedPath(db, entry.path, 'program', installation)
          if (isInterpreter(path) && !entry.args.some(a => a.trim())) reject('invalid_program')
          ceiling.programs.push({ ...entry, path })
        }
        catch { reject('invalid_program') }
      }
      const names = programs.map(p => p.name)
      if (names.length) {
        db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify(ceiling), id)
        db.prepare('INSERT INTO flags VALUES (?)').run(binding(id, name, names, ceiling))
      }
      db.prepare('INSERT INTO grants(connection,agent,root,dev,ino,write,commands,programs,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, name, root.path, root.dev, root.ino, +ceiling.write, commands, JSON.stringify(names), now, expiresAt)
      recordClock(db, id, name, now, expiresAt)
      // Reserve the journal before publishing the connection. Recovery must
      // never create a replacement journal for an already prepared operation.
      const cfg = verifierConfig(db, id, name, now)
      mkdirSync(cfg.stateDir)
      const journal = new Journal(cfg)
      try {
        journal.db.exec('CREATE TABLE verifier_identity(id TEXT PRIMARY KEY) STRICT')
        journal.db.prepare('INSERT INTO verifier_identity VALUES (?)').run(randomUUID())
      } finally { journal.db.close() }
      db.prepare('UPDATE grants SET journal=1 WHERE connection=? AND agent=?').run(id, name)
      return { ok: true, verifierConnection: id, verifierConnectionKey: hash(id).slice(0,12),
        verifierAgent: name, verifierGeneration: 'legacy:0', activated: true, expiresAt }
    }
    if (!db.isTransaction) return transaction(db, activate)
    db.exec('SAVEPOINT verifier_init')
    try {
      const result = activate()
      db.exec('RELEASE verifier_init')
      return result
    } catch (e) { db.exec('ROLLBACK TO verifier_init; RELEASE verifier_init'); throw e }
  } catch (e) {
    if (written) try { unlinkSync(keyFile(id)) } catch { /* orphaned ciphertext is unusable */ }
    if (e instanceof ManagedError) throw e
    reject('verifier_credential_unavailable')
  }
}

// Reads a credential through a separate process, so no read snapshot is held here.
export function inspectHostVerifier(db: DatabaseSync, data: unknown, clock: Clock = Date.now) {
  const now = timeOf(clock)
  const { verifierConnection: id, verifierAgent: name, connection: worker, workerAgent, copyRoot } = parse(lookup, data)
  if (!hostVerifier(db, id) || !!worker !== !!workerAgent || (worker && hostVerifier(db, worker))) reject('invalid_input')
  const verifierGeneration = currentGeneration(db, id, name)
  let activated = false
  try {
    const cfg = verifierConfig(db, id, name, now)
    const pub = createPublicKey(credential(id)).export({ type: 'spki', format: 'der' }).toString('base64')
    activated = cfg.journalExpected && lstatSync(join(cfg.stateDir,'journal.db')).isFile() && registered(db, id, pub)
  } catch { /* unknown or revoked remains inactive */ }
  const generation = worker && workerAgent ? currentGeneration(db, worker, workerAgent) : null
  const grant = worker && workerAgent ? checkPermission(db, worker, workerAgent, now, stopCount(db), true) : null
  const workerLive = worker ? !!grant && !generation?.startsWith('policy:') : null
  if (copyRoot && activated && grant) checkCopyLocation(copyRoot, [grant.root, verifierConfig(db,id,name,now).root])
  return { ok: true, activated, verifierGeneration, generation, workerLive }
}

function registered(db: DatabaseSync, id: string, pub: string) {
  return !!db.prepare(`SELECT 1 FROM connections c JOIN clients k ON k.id=c.client WHERE ${isHostVerifier('c.id')} ` +
    "AND c.id=? AND c.activated=1 AND c.revoked=0 AND k.secret_hash=? AND k.redirects='[]'").get(id, hash(pub))
}
export const verifierRequest = z.strictObject({ ...identity, runId: z.string().min(1).max(128),
  attemptId: z.string().min(1).max(128), executionCheckId: z.string().min(1).max(128),
  stage: z.enum(['build','check']).default('check'), tool: z.enum(['pc_exec','pc_job']) })
export type VerifierRequest = z.infer<typeof verifierRequest>
const message = (nonce: string, request: VerifierRequest) => Buffer.from(canonical(['ilson-verifier-v1', nonce, request]))
export function signRequest(request: VerifierRequest) {
  const key = credential(request.verifierConnection)
  const pub = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  return (nonce: string) => ({ request, pub, signature: sign(null, message(nonce, request), key).toString('base64') })
}
export function authenticateVerifier(db: DatabaseSync, nonce: string, data: unknown) {
  const { request, pub, signature } = parse(z.strictObject({ request: verifierRequest,
    pub: z.string().max(128), signature: z.string().max(128) }), data)
  if (!registered(db, request.verifierConnection, pub) ||
      !verify(null, message(nonce, request), createPublicKey({ key: Buffer.from(pub,'base64'), type: 'spki', format: 'der' }),
        Buffer.from(signature, 'base64'))) reject('verifier_unauthorized')
  return request
}

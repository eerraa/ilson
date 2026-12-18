// One-shot owner authorization for single tool calls that a policy gate refers to the owner.
// Rows live only in the owner's private state.db. Each row binds one exact request of one connection
// under one policy epoch. An approval is consumed by the first identical retry; a denial suppresses
// repeats until the row expires. Nothing here executes the request.
// Errors carry fixed messages only. Arguments, reasons and details never reach an error or a log.
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

export type Authorization = 'approved' | 'denied' | 'pending'
export type ApprovalItem = { id:string, agent:string, tool:string, reason:string, created:number, expires:number, detail:string }

const TABLE = 'policy_approvals'
const lifetime = 5 * 60_000
const perConnection = 24
const detailLimit = 32_768
const fieldLimit = 4_096
const depthLimit = 200

const schema = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  id TEXT PRIMARY KEY CHECK (length(id) = 43),
  connection TEXT NOT NULL,
  epoch TEXT NOT NULL,
  binding TEXT NOT NULL,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','denied')),
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  UNIQUE (connection, binding)
) STRICT;
CREATE INDEX IF NOT EXISTS ${TABLE}_expires ON ${TABLE} (expires);`

const itemId = z.string().regex(/^[\w-]{43}$/)
const connectionKey = z.string().regex(/^[\w-]{12}$/)
const inspectRequest = z.strictObject({ action:z.literal('approvals'), key:connectionKey })
const applyRequest = z.strictObject({ action:z.literal('decide'), key:connectionKey, id:itemId, allow:z.boolean() })

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

function fail(): never {
  throw new TypeError('policy approval: invalid call')
}

function requireText(value: unknown, empty = false): asserts value is string {
  if (typeof value !== 'string' || (!empty && value.length === 0)) fail()
}

function requireTime(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail()
}

function requireWriter(db: DatabaseSync) {
  if (!db.isTransaction) throw new Error('policy approval: no open transaction')
}

function tableExists(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)
}

// Expired rows of every connection and rows of this connection from another policy epoch go first.
function sweep(db: DatabaseSync, id: string, epoch: string, now: number) {
  db.prepare(`DELETE FROM ${TABLE} WHERE expires <= ?`).run(now)
  db.prepare(`DELETE FROM ${TABLE} WHERE connection = ? AND epoch <> ?`).run(id, epoch)
}

// Accepts only what JSON.parse can produce, so the pretty text is an exact image of the request.
// Work is bounded before stringify: string characters and value count both cap the output size.
function plainJson(value: unknown): boolean {
  let budget = detailLimit
  const ancestors = new Set<object>()
  const visit = (node: unknown, depth: number): boolean => {
    if (--budget < 0 || depth > depthLimit) return false
    if (node === null || typeof node === 'boolean') return true
    if (typeof node === 'number') return Number.isFinite(node)
    if (typeof node === 'string') return (budget -= node.length) >= 0
    if (typeof node !== 'object' || ancestors.has(node)) return false
    if (Object.getOwnPropertySymbols(node).length) return false
    const descriptors = Object.getOwnPropertyDescriptors(node)
    ancestors.add(node)
    try {
      if (Array.isArray(node)) {
        if (Object.getPrototypeOf(node) !== Array.prototype) return false
        for (let i = 0; i < node.length; i++) {
          const entry = descriptors[i]
          if (!entry || !('value' in entry) || !entry.enumerable || !visit(entry.value, depth + 1)) return false
        }
        // Only indices and length: no extra properties that JSON.stringify would drop.
        return Object.keys(descriptors).length === node.length + 1
      }
      const prototype = Object.getPrototypeOf(node)
      if (prototype !== Object.prototype && prototype !== null) return false
      for (const [name, entry] of Object.entries(descriptors)) {
        if (!('value' in entry) || !entry.enumerable) return false
        if ((budget -= name.length) < 0 || !visit(entry.value, depth + 1)) return false
      }
      return true
    } finally {
      ancestors.delete(node)
    }
  }
  return visit(value, 0)
}

// The exact text the owner reviews, or undefined when the request cannot be shown in full.
function detailOf(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args) || !plainJson(args)) return undefined
  const detail = JSON.stringify(args, null, 2)
  return bytes(detail) <= detailLimit ? detail : undefined
}

// SHA-256 over an unambiguous encoding of every field the decision depends on.
function bindingOf(fields: string[]) {
  return createHash('sha256').update(JSON.stringify(['ilson-policy-approval-1', ...fields]), 'utf8').digest('base64url')
}

/**
 * Called inside the caller's write transaction when the gate refers one call to the owner.
 * Returns 'approved' once per owner approval, 'denied' while a denial stands or when the request
 * cannot be queued or shown in full, and 'pending' otherwise.
 */
export function authorizeOnce(db: DatabaseSync, id: string, epoch: string, agent: string, tool: string,
  args: Record<string, unknown>, reason: string, scope: string, now: number): Authorization {
  requireText(id); requireText(epoch); requireText(agent); requireText(tool)
  requireText(reason, true); requireText(scope, true); requireTime(now)
  requireWriter(db)

  const exists = tableExists(db)
  if (exists) sweep(db, id, epoch, now)

  if (bytes(agent) > fieldLimit || bytes(tool) > fieldLimit || bytes(reason) > fieldLimit) return 'denied'
  const detail = detailOf(args)
  if (detail === undefined) return 'denied'
  const binding = bindingOf([id, epoch, scope, agent, tool, reason, detail])

  if (exists) {
    const row = db.prepare(`SELECT id, state FROM ${TABLE} WHERE connection = ? AND binding = ?`).get(id, binding)
    if (row) {
      if (row.state === 'denied') return 'denied'
      if (row.state !== 'approved') return 'pending'
      // One-shot: the deleting statement decides. A second writer finds no row and queues anew.
      const consumed = db.prepare(`DELETE FROM ${TABLE} WHERE id = ? AND state = 'approved'`).run(String(row.id))
      return consumed.changes === 1 ? 'approved' : 'pending'
    }
    const count = db.prepare(`SELECT count(*) AS n FROM ${TABLE} WHERE connection = ?`).get(id)
    if (Number(count?.n) >= perConnection) return 'denied'
  } else {
    db.exec(schema)
  }

  db.prepare(`INSERT INTO ${TABLE} (id, connection, epoch, binding, agent, tool, reason, detail, state, created, expires)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .run(randomBytes(32).toString('base64url'), id, epoch, binding, agent, tool, reason, detail, now, now + lifetime)
  return 'pending'
}

/** Read-only. Open requests of one connection under the current epoch. A missing table counts as none. */
export function pendingCount(db: DatabaseSync, id: string, epoch: string, now: number): number {
  requireText(id); requireText(epoch); requireTime(now)
  if (!tableExists(db)) return 0
  const row = db.prepare(`SELECT count(*) AS n FROM ${TABLE}
    WHERE connection = ? AND epoch = ? AND state = 'pending' AND expires > ?`).get(id, epoch, now)
  return Number(row?.n ?? 0)
}

/** Removes every request, decision and detail of one connection. Run in the caller's writer. */
export function clearApprovals(db: DatabaseSync, id: string): void {
  requireText(id)
  if (tableExists(db)) db.prepare(`DELETE FROM ${TABLE} WHERE connection = ?`).run(id)
}

type Review =
  | { status:'ok', items:ApprovalItem[] }
  | { status:'ok', applied:true }
  | { status:'changed' }
  | { status:'invalid' }

/**
 * Local owner review, inside the caller's transaction. The caller has already matched the key to
 * the active connection `id`. Step 'inspect' lists open requests; step 'apply' decides one.
 */
export function reviewApprovals(db: DatabaseSync, id: string, epoch: string, step: string, data: unknown, now: number): Review {
  requireText(id); requireText(epoch); requireTime(now)
  requireWriter(db)
  const exists = tableExists(db)
  if (exists) sweep(db, id, epoch, now)

  if (step === 'inspect') {
    if (!inspectRequest.safeParse(data).success) return { status:'invalid' }
    if (!exists) return { status:'ok', items:[] }
    const rows = db.prepare(`SELECT id, agent, tool, reason, created, expires, detail FROM ${TABLE}
      WHERE connection = ? AND epoch = ? AND state = 'pending' AND detail IS NOT NULL ORDER BY created, rowid`).all(id, epoch)
    return { status:'ok', items:rows.map(row => ({ id:String(row.id), agent:String(row.agent), tool:String(row.tool),
      reason:String(row.reason), created:Number(row.created), expires:Number(row.expires), detail:String(row.detail) })) }
  }

  if (step === 'apply') {
    const parsed = applyRequest.safeParse(data)
    if (!parsed.success) return { status:'invalid' }
    if (!exists) return { status:'changed' }
    // The detail goes with the decision. Only the binding and the verdict remain until expiry.
    const decided = db.prepare(`UPDATE ${TABLE} SET state = ?, detail = NULL
      WHERE id = ? AND connection = ? AND epoch = ? AND state = 'pending' AND expires > ?`)
      .run(parsed.data.allow ? 'approved' : 'denied', parsed.data.id, id, epoch, now)
    return decided.changes === 1 ? { status:'ok', applied:true } : { status:'changed' }
  }

  return { status:'invalid' }
}

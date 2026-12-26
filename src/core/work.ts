import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { Grant } from '../grants.ts'
import type { Clock } from '../state.ts'

export type Ticket = { runId: string, attemptId: string, id: string, boot: string }
export type WorkHooks = {
  admit(db: DatabaseSync, grant: Grant, id: string, boot: string, clock: Clock): Ticket | false | undefined
  current(db: DatabaseSync, grant: Grant, clock: Clock, ticket?: Ticket): boolean
  workerCurrent(db: DatabaseSync, grant: Grant, clock: Clock): boolean
  monitor(db: DatabaseSync, id: string, key: string): void
  finish(db: DatabaseSync, ticket: Ticket, uncertain: boolean, clock: Clock): void
  job(db: DatabaseSync, grant: Grant, id: string, boot: string, starting: boolean): void
  interrupted(db: DatabaseSync, grant: Grant, boot: string, clock: Clock): void
  tick(db: DatabaseSync, boot: string, clock: Clock): void
  expireApprovals(db: DatabaseSync, now: number): void
  reconcile(db: DatabaseSync, now: number): void
  checkDeletionSchema(db: DatabaseSync): void
  deletionState(db: DatabaseSync, id: string): Record<string, SQLOutputValue>[]
  removeConnection(db: DatabaseSync, id: string): void
}

// A missing implementation must never turn a bound grant into an ordinary grant.
// These callbacks can run inside a SQLite transaction and must stay synchronous.
let load: (() => WorkHooks) | undefined
export function registerWorkHooks(factory: () => WorkHooks) {
  if (load) throw new Error('Work hooks already registered')
  load = factory
}

export function workHooks() {
  if (!load) throw new Error('Work hooks unavailable')
  return load()
}

// A connection that reaches this PC through an OpenAI Secure MCP Tunnel. Nobody signs in there: whoever may use the tunnel
// in ChatGPT uses the connection. Its client is the tunnel, under an ID that no registered client can have, so one tunnel
// belongs to one connection and no sign-in ever matches it. connections.tunnel_key holds OpenAI's runtime key, encrypted
// by Windows for this user. How it runs is in runtime/tunnel.ts.
import type { DatabaseSync } from 'node:sqlite'

export const isTunnel = "connections.client GLOB 'tunnel:*'"
export const tunnelClient = (tunnel: string) => 'tunnel:' + tunnel
export const hasTunnel = (db: DatabaseSync) =>
  !!db.prepare(`SELECT 1 FROM connections WHERE activated AND NOT revoked AND ${isTunnel} LIMIT 1`).get()

// Stores a key or, with null, removes it. The one before is overwritten in the file, which SQLite otherwise leaves to chance.
export function setTunnelKey(db: DatabaseSync, id: string, key: string | null) {
  db.exec('PRAGMA secure_delete=ON')
  db.prepare('UPDATE connections SET tunnel_key=? WHERE id=?').run(key, id)
}

// What the running server last saw of the client. Kept by connection ID, so it goes with the connection.
const states = ['starting', 'online', 'key', 'tunnel', 'network', 'service', 'stopped', 'secret'] as const
export type TunnelState = typeof states[number]
export const stateKey = 'tunnel-state:'
export function noteTunnel(db: DatabaseSync, id: string, state: TunnelState) {
  db.prepare('INSERT OR REPLACE INTO numbers SELECT ?,? FROM connections WHERE id=?').run(stateKey + id, states.indexOf(state), id)
}
export const tunnelState = (db: DatabaseSync, id: string) =>
  states[Number(db.prepare('SELECT value FROM numbers WHERE name=?').get(stateKey + id)?.value ?? 0)] ?? 'starting'

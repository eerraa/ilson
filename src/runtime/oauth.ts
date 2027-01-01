import { timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { displayNumber, enrolling, hash, random, sweep, transaction } from '../state.ts'
import { isHostVerifier } from '../core/grant-life.ts'

export class OAuthError extends Error {}

// Local verifier clients never participate in the OAuth lifecycle, even if
// stale authorization attempts or tokens exist from an earlier installation.
function ordinaryClient(db: DatabaseSync, client: unknown) {
  if (typeof client === 'string' && db.prepare(`SELECT 1 FROM connections c
      WHERE c.client=? AND ${isHostVerifier('c.id')}`).get(client))
    throw new OAuthError('invalid_client')
}

function requireValid(value: unknown, error = 'invalid_request'): asserts value {
  if (!value) throw new OAuthError(error)
}

export function metadata(issuer: string, path: string) {
  if (path.endsWith('oauth-authorization-server')) {
    return {
      issuer, authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token', registration_endpoint: issuer + '/register',
      scopes_supported: ['mcp'], response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      authorization_response_iss_parameter_supported: true,
    }
  }
  return { resource: issuer + '/mcp', authorization_servers: [issuer], scopes_supported: ['mcp'], bearer_methods_supported: ['header'] }
}

const registration = z.object({
  client_name: z.string().max(200).default('Unnamed client'),
  redirect_uris: z.array(z.string()).min(1),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_basic', 'client_secret_post']).default('none'),
})

export function register(db: DatabaseSync, hosts: string[], body: unknown, clock: () => number) {
  if (body && typeof body === 'object' && 'client_id' in body) ordinaryClient(db, body.client_id)
  const registrationResult = registration.safeParse(body)
  requireValid(registrationResult.success, 'invalid_client_metadata')
  const info = registrationResult.data
  for (const uri of info.redirect_uris) {
    const url = URL.parse(uri)
    requireValid(/^https:\/\//i.test(uri) && url?.protocol === 'https:' && hosts.includes(url.host) && !url.username &&
      !url.password && !uri.includes('#') && !/[\s\\]/.test(uri), 'invalid_redirect_uri')
  }
  const id = random()
  const method = info.token_endpoint_auth_method
  const secret = method === 'none' ? undefined : random()
  const now = transaction(db, () => {
    const time = clock()
    requireValid(enrolling(db, time), 'enrollment_closed')
    const unconnected = 'NOT EXISTS (SELECT 1 FROM connections WHERE clients.id IN (client,held_client))'
    const { count } = db.prepare('SELECT count(*) AS count FROM clients WHERE ' + unconnected).get()!
    if (Number(count) >= 256) {
      db.prepare(`DELETE FROM clients WHERE id = (
        SELECT id FROM clients WHERE ${unconnected} ORDER BY rowid LIMIT 1)`).run()
    }
    db.prepare('INSERT INTO clients (id,name,redirects,method,secret_hash) VALUES (?, ?, ?, ?, ?)')
      .run(id, info.client_name, JSON.stringify(info.redirect_uris), method, secret ? hash(secret) : null)
    return time
  })
  return {
    ...info, scope: 'mcp', client_id: id, client_id_issued_at: Math.floor(now / 1000),
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
  }
}

function checkParams(params: URLSearchParams, issuer: string) {
  const names = new Set<string>()
  for (const name of params.keys()) {
    requireValid(!names.has(name))
    names.add(name)
  }
  requireValid(!params.has('resource') || params.get('resource') === issuer + '/mcp', 'invalid_target')
}

export function authorize(db: DatabaseSync, params: URLSearchParams, issuer: string, remote: string, clock: () => number) {
  checkParams(params, issuer)
  const client = params.get('client_id')
  ordinaryClient(db, client)
  const redirect = params.get('redirect_uri')
  const challenge = params.get('code_challenge') ?? ''
  requireValid(params.get('response_type') === 'code' && params.get('code_challenge_method') === 'S256'
    && /^[\w-]{43}$/.test(challenge))
  return transaction(db, () => {
    const now = clock()
    requireValid(enrolling(db, now), 'enrollment_closed')
    const row = db.prepare('SELECT redirects FROM clients WHERE id=?').get(client)
    requireValid(row && JSON.parse(String(row.redirects)).includes(redirect))
    sweep(db, now)
    db.prepare('DELETE FROM attempts WHERE expires<=?').run(now)
    const open = db.prepare("SELECT count(*) AS n FROM attempts WHERE status='pending'").get()!
    if (Number(open.n) >= 5) return
    // Requests side by side never show the same number.
    let attempt, number
    do {
      attempt = random()
      number = displayNumber(hash(attempt))
    } while (db.prepare('SELECT 1 FROM attempts WHERE display_hash=?').get(hash(number)))
    db.prepare(`INSERT INTO attempts
      (attempt_hash,display_hash,client,redirect,state,challenge,remote,created,expires)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(hash(attempt), hash(number), client, redirect, params.get('state'), challenge, remote, now, now + 600_000)
    return { number, attempt }
  })
}

export function attemptStatus(db: DatabaseSync, secret: string, now: number, issuer?: string) {
  const attempt = hash(secret)
  return transaction(db, () => {
    const row = db.prepare(`SELECT status, state, redirect, revoked FROM attempts
      LEFT JOIN connections ON connections.id=attempts.connection
      WHERE attempt_hash=? AND expires>? AND status!='issued'
      AND NOT ${isHostVerifier('attempts.connection')}`).get(attempt, now)
    if (!row) return { status: 'expired' }
    if (row.status === 'pending' && !enrolling(db, now)) return { status: 'expired' }
    if (row.revoked) return { status: 'denied' }
    if (!issuer || row.status !== 'approved') return { status: String(row.status) }
    const code = random()
    db.prepare("UPDATE attempts SET status='issued', code_hash=?, expires=? WHERE attempt_hash=?")
      .run(hash(code), now + 60_000, attempt)
    const redirect = new URL(String(row.redirect))
    redirect.searchParams.set('code', code)
    if (row.state !== null) redirect.searchParams.set('state', String(row.state))
    redirect.searchParams.set('iss', issuer)
    return { status: 'issued', location: redirect.href }
  })
}

function authenticate(db: DatabaseSync, params: URLSearchParams, authorization?: string) {
  let client = params.get('client_id')
  let secret = params.get('client_secret')
  let method = secret === null ? 'none' : 'client_secret_post'
  if (authorization !== undefined) {
    requireValid(/^Basic [A-Za-z0-9+/]+=*$/i.test(authorization) && secret === null, 'invalid_client')
    const parts = Buffer.from(authorization.slice(6), 'base64').toString().split(':')
    requireValid(parts.length === 2 && (!client || client === parts[0]), 'invalid_client')
    client = parts[0]!
    secret = parts[1]!
    method = 'client_secret_basic'
  }
  requireValid(client, 'invalid_client')
  ordinaryClient(db, client)
  const row = db.prepare('SELECT method,secret_hash FROM clients WHERE id=?').get(client)
  requireValid(row?.method === method, 'invalid_client')
  if (secret !== null) {
    requireValid(timingSafeEqual(Buffer.from(hash(secret)), Buffer.from(String(row.secret_hash))), 'invalid_client')
  }
  return client
}

// The connection whose code or refresh token this request holds, only to count its calls. token() checks everything.
export function tokenConnection(db: DatabaseSync, params: URLSearchParams, now: number) {
  const row = db.prepare("SELECT connection FROM tokens WHERE token_hash=? AND kind='refresh' AND expires>? " +
    'UNION ALL SELECT connection FROM attempts WHERE code_hash=? AND expires>?')
    .get(hash(params.get('refresh_token') ?? ''), now, hash(params.get('code') ?? ''), now)
  return row && String(row.connection)
}

export function token(db: DatabaseSync, params: URLSearchParams, authorization: string | undefined,
                      issuer: string, now: number) {
  checkParams(params, issuer)
  return transaction(db, () => {
    const client = authenticate(db, params, authorization)
    let connection: string
    switch (params.get('grant_type')) {
      case 'authorization_code': {
        const verifier = params.get('code_verifier') ?? ''
        requireValid(/^[\w.~-]{43,128}$/.test(verifier), 'invalid_grant')
        const row = db.prepare(`DELETE FROM attempts WHERE code_hash=? AND client=? AND redirect=?
          AND challenge=? AND expires>? AND connection IN (SELECT id FROM connections WHERE NOT revoked
            AND NOT ${isHostVerifier('connections.id')})
          RETURNING connection`).get(hash(params.get('code') ?? ''), client, params.get('redirect_uri'), hash(verifier), now)
        requireValid(row, 'invalid_grant')
        connection = String(row.connection)
        db.prepare('UPDATE connections SET activated=1 WHERE id=?').run(connection)
        break
      }
      case 'refresh_token': {
        const presented = hash(params.get('refresh_token') ?? '')
        const row = db.prepare(`SELECT connection FROM tokens JOIN connections ON connections.id=tokens.connection
          WHERE token_hash=? AND client=? AND kind='refresh' AND expires>? AND NOT revoked`)
          .get(presented, client, now)
        requireValid(row, 'invalid_grant')
        connection = String(row.connection)
        db.prepare("DELETE FROM tokens WHERE connection=? AND kind='refresh' AND token_hash!=?")
          .run(connection, presented)
        // A retry can rotate again, but never extends a previous grace period.
        db.prepare("UPDATE tokens SET expires=min(expires, ?) WHERE connection=? AND kind='refresh'")
          .run(now + 60_000, connection)
        break
      }
      default: throw new OAuthError('unsupported_grant_type')
    }
    db.prepare('DELETE FROM tokens WHERE expires<=?').run(now)
    const insert = db.prepare('INSERT INTO tokens (token_hash,connection,kind,expires) VALUES (?,?,?,?)')
    const access = random()
    const refresh = random()
    insert.run(hash(access), connection, 'access', now + 3600_000)
    insert.run(hash(refresh), connection, 'refresh', now + 30 * 86400_000)
    return { access_token: access, token_type: 'Bearer', scope: 'mcp', expires_in: 3600, refresh_token: refresh }
  })
}

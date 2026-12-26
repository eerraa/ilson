// A refusal of an owner's request. `code` is for other modules; the sentence is only for people, so
// it can be reworded without changing what a manager shows.
const startupHints = {
  public_url_missing: 'No public URL is set. Set it in Manager > Settings, or run this CLI with config set public-url "https://your-host.example" using your own HTTPS origin. Then run up.',
  public_url_invalid: 'Enter your HTTPS origin only (for example, https://ilson.example.org). Leave off /mcp, other paths and query strings. Use /mcp only in the connector.',
  issuer_mismatch: 'This home is pinned to a different issuer. Restore the original public HTTPS address in config.json before starting. If this was a local-mode home, keep it and use a separate ILSON_HOME for public setup.',
  database_incompatible: 'Unsupported database format in state.db. After an update or rollback, stop and use the last working program version with the same Ilson data folder. To start over, use a separate empty ILSON_HOME and enroll there. Leave the existing data in place.',
  config_invalid: 'Cannot use config.json in the Ilson data folder (ILSON_HOME, normally %USERPROFILE%\\.ilson). Check its JSON and setting values, or restore a known-good copy of just config.json. Leave state.db in place.',
  router_port_in_use: 'The local router port is already in use. Free this port, or choose a free local forwarding port in Manager > Settings and update your tunnel or proxy to match.',
  router_port_unavailable: 'Windows will not let Ilson listen on this local router port. Choose another local forwarding port in Manager > Settings and update your tunnel or proxy to match.',
} as const
type StartupCode = keyof typeof startupHints
export type OwnerCode = 'grant_exists' | 'grant_missing' | 'grant_not_renewable' | 'grant_hours' | 'preset_inactive' |
  'outside_ceiling' | 'folder_refused' | StartupCode

export class OwnerError extends Error {
  readonly code: OwnerCode
  constructor(message: string, code: OwnerCode) {
    super(message)
    this.code = code
  }
}
// Only fixed operator guidance, a validated local port and names of settings may be returned to the web manager.
export class StartupError extends OwnerError {
  // at: the local port, or the names of the settings that do not fit.
  constructor(code: StartupCode, at?: string) {
    super((at ? at + ': ' : '') + startupHints[code], code)
  }
}

export function routerBindError(error: unknown, port: number) {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EADDRINUSE') return new StartupError('router_port_in_use', '127.0.0.1:' + port)
  if (code === 'EACCES') return new StartupError('router_port_unavailable', '127.0.0.1:' + port)
  return error
}

export const ownerCode = (error: unknown) => error instanceof OwnerError ? error.code : undefined

export function check(condition: unknown, message: string, code?: OwnerCode): asserts condition {
  if (!condition) throw code ? new OwnerError(message, code) : new Error(message)
}

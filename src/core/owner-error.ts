// A refusal of an owner's request. `code` is for other modules; the sentence is only for people, so
// it can be reworded without changing what a manager shows.
const startupHints = {
  public_url_missing: 'No public URL is set. Set it in Manager > Settings, or run this CLI with config set public-url "https://your-host.example" using your own HTTPS origin. Then run up.',
  public_url_invalid: 'Enter your HTTPS origin only (for example, https://ilson.example.org). Leave off /mcp, other paths and query strings. Use /mcp only in the connector.',
  issuer_mismatch: 'This home is pinned to a different issuer. In Manager > Settings, enter that public address again, or enter the new one to move the connections to it.',
  database_incompatible: 'Unsupported database format in state.db. Leave that data folder as it is. Use a separate empty ILSON_HOME and enroll there.',
  database_unreadable: 'state.db in the Ilson data folder (ILSON_HOME, normally %USERPROFILE%\\.ilson) is damaged. It holds the connections and grants. Quit Ilson and restore the data folder from a backup. Without one, move every file whose name begins with state.db out of the folder. Ilson then starts a new one, and all connections have to be made again.',
  data_folder_denied: 'Ilson cannot write to its data folder. Check that its drive is connected, that your Windows account has full control of the folder and everything in it (Properties > Security), and that none of its files is read-only. To use another folder instead, set ILSON_HOME to it. All connections then have to be made again.',
  config_invalid: 'Cannot use config.json in the Ilson data folder (ILSON_HOME, normally %USERPROFILE%\\.ilson). Check its JSON and setting values, or restore a known-good copy of just config.json. Leave state.db in place.',
  config_locked: 'config.json in the Ilson data folder (ILSON_HOME, normally %USERPROFILE%\\.ilson) cannot be opened now. Close the program that is using it and try again. If that does not help, check the permissions of the file.',
  logon_conflict: 'Another Ilson installation is set to start at sign-in. Turn it off there first. Nothing was changed.',
  logon_too_long: 'The start command is longer than the 260 characters Windows allows. Move the installation to a shorter path. Nothing was changed.',
  logon_incomplete: 'The launcher, Node or supervisor is missing. Repair the installation. Nothing was changed.',
  router_port_in_use: 'The local router port is already in use. Free this port, or choose another one in Manager > Settings or with config set port <number>, and update your tunnel or proxy to match.',
  router_port_unavailable: 'Windows will not let Ilson listen on this local router port. Choose another one in Manager > Settings or with config set port <number>, and update your tunnel or proxy to match.',
} as const
type StartupCode = keyof typeof startupHints
export type OwnerCode = 'grant_exists' | 'grant_missing' | 'grant_not_renewable' | 'grant_hours' | 'preset_inactive' |
  'outside_ceiling' | 'folder_refused' | 'folder_unknown' | 'server_running' | StartupCode

export class OwnerError extends Error {
  readonly code: OwnerCode
  constructor(message: string, code: OwnerCode) {
    super(message)
    this.code = code
  }
}
// Only fixed operator guidance, a validated local port, names of settings and the data folder may be returned to the web manager.
export class StartupError extends OwnerError {
  // at: the local port, the names of the settings that do not fit, or the data folder.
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

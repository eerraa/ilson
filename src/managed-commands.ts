// Keep the host command table available without loading handlers on ordinary CLI calls.
export const managedCommands: ReadonlySet<string> = new Set(['managed-bind', 'managed-resume', 'managed-unbind',
  'managed-decision', 'acceptance-lock', 'acceptance-cancel', 'host-events', 'host-state', 'host-registration',
  'verify-prepare', 'verify-finalize', 'host-verifier'])

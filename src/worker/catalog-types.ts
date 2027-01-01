// Private manifest fields stay in the worker. Only CatalogEntry is sent to the interpreter.
export type Schema = Record<string, unknown>
export type CatalogEntry = {
  namespace: string
  summary: string
  name: string
  description: string
  inputSchema: Schema
  outputSchema?: Schema
  // Derived from the approved bundle when loading a route, never required in a saved manifest.
  skill?: true
  png?: true
  reuse?: true
}
export type FixedTool = {
  name: string
  description: string
  input: Record<string, string | boolean | number>
  resultSha256?: string
}
export type McpSource = {
  namespace: string
  summary: string
  command: string
  args: string[]
  cwd: string
  isolatedEnv?: Record<string, string>
  tools: (string | FixedTool)[]
  timeoutMs?: number
  reuse?: boolean
  idleSeconds?: number
  png?: boolean
  pngMaxEdge?: number
  isolatedHome?: boolean
  assets?: { path: string, sha256: string }[]
}
export type HttpSource = Omit<McpSource, 'command' | 'args' | 'cwd' | 'assets' | 'isolatedEnv'> & {
  http: import('./mcp-http.ts').HttpConfig
}
export type ServerSource = McpSource | HttpSource
export type SkillSource = {
  namespace: string
  root: string
  skills: string[]
}

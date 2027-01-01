// One MCP request as ChatGPT, Codex and Claude Code send it: each says for itself which protocol it speaks.
const prefix = 'io.modelcontextprotocol/', version = '2026-07-28'

export function mcpCall(method: string, params: Record<string, any> = {}, id: number | string = 1) {
  const _meta = { [prefix + 'protocolVersion']: version, [prefix + 'clientInfo']: { name: 'example', version: '1.0' },
    [prefix + 'clientCapabilities']: {}, ...params._meta }
  return { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta } }), headers: {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': version, 'Mcp-Method': method,
    ...(typeof params.name === 'string' && { 'Mcp-Name': params.name }) } as Record<string, string> }
}

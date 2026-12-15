import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

// No real devices, external endpoints or workstation settings.
if (process.argv[2] === 'synthetic-stdio') {
  const mode = process.argv[3]
  const record = event => appendFileSync('events.txt', event + '\n')
  const server = new McpServer({ name: 'fixture', version: '1.0.0' })
  const inputSchema = { type:'object', properties:{ label:{ type: 'string' } }, required:['label'], additionalProperties:false }
  const outputSchema = { type:'object', properties:{ result:{ type:'string' } }, required:['result'] }
  const first = { name:'read-text', description:'Fixed text', inputSchema }
  const second = { name:'structured', inputSchema, outputSchema }
  let calls = 0
  record('start')
  process.once('exit', () => record('exit'))
  process.stderr.write('fixture-only diagnostic\n')
  server.server.registerCapabilities({tools:{}})
  server.server.setRequestHandler('tools/list', ({params}) => {
    record('list')
    if (mode === 'cycle') return { tools:[first], nextCursor:'again' }
    if (mode === 'duplicate') return { tools:[first,first] }
    if (mode === 'changed' || (mode === 'drift' && calls)) return { tools:[{ ...first, description:'Changed text' }] }
    if (mode === 'changed-input') return { tools:[{ ...first, inputSchema:{ type:'object' }}] }
    if (mode === 'changed-output') return { tools:[{...second,outputSchema:{type:'object'}}] }
    if (mode === 'wait-list') return new Promise(() => {})
    return params?.cursor === 'next' ? {tools:[second]} :
      {tools:[first,{ name:'hidden', inputSchema, annotations:{readOnlyHint:true} }], nextCursor:'next'}
  })
  server.server.setRequestHandler('tools/call', ({params}) => {
    record('call ' + params.name)
    calls++
    const label=params.arguments.label
    if (mode === 'session' && label === 'pause') return new Promise(() => {})
    if (mode === 'session' && label === 'disconnect') process.exit(0)
    const text = text => ({type:'text',text})
    if (mode === 'asset') return {content:[text(readFileSync(join(process.env.ILSON_ASSETS,'approved.exr'),'utf8'))]}
    if (mode === 'fail') return { isError:true,content:[text('fixture-only diagnostic')] }
    if (mode === 'throw') throw new Error('fixture-only diagnostic')
    if (mode === 'image') return { content:[text('discard'),{type:'image',data:'AA==',mimeType:'image/png'}] }
    if (mode === 'png') {
      const png = {type:'image',data:readFileSync('sample.png','base64'),mimeType:'image/png',_meta:{internal:'private'}}
      return {content:label==='mixed' ? [text('caption'),png,png] : [png]}
    }
    if (mode === 'empty') return {content:[]}
    if (mode === 'large') return {content:[text('q'.repeat(1100000))]}
    if (mode === 'delay') return new Promise(() => {})
    if (mode === 'home') return {content:[text(JSON.stringify(
      ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP'].map(k=>process.env[k])
    ))]}
    if (mode === 'environment') return {content:[text(JSON.stringify({
      sentinel:!!process.env.ILSON_FIXTURE_MARKER, profile:!!process.env.USERPROFILE,
      extra:process.argv.slice(4), cwd:process.cwd(),
    }))]}
    if (mode === 'session') return {content:[text(label + ':' + calls)]}
    if (params.name === 'structured') {
      return {content:[text('fallback')],structuredContent:{result:mode==='bad-output'? 123 : label}}
    }
    return {content:[text('value'),text(label)]}
  })
  await server.connect(new StdioServerTransport())
}

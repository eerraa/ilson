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
    if (mode === 'many') {
      const start = Number(params?.cursor ?? 0), end = Math.min(start+200,3200)
      return {tools:Array.from({length:end-start},(_,i)=>({...first,name:'probe-'+(i+start),description:'Select row '+(i+start)})),
        ...(end<3200 && {nextCursor:String(end)})}
    }
    if (mode === 'sparse') {
      const total=Number(process.argv[4] ?? 16000), start=Number(params?.cursor ?? 0), end=Math.min(start+400,total)
      return {tools:Array.from({length:end-start},(_,i)=>({name:'probe-'+(start+i),inputSchema:{type:'object'}})),
        ...(end<total && {nextCursor:String(end)})}
    }
    if (mode === 'colliding-tools') return {tools:['read-text','read_text','other','not-selected'].map(name=>({...first,name}))}
    if (mode === 'list-alias') return {tools:['list-tools','ilsonListTools',first.name].map(name=>({...first,name}))}
    if (mode === 'cycle') return { tools:[first], nextCursor:'again' }
    if (mode === 'duplicate') return { tools:[first,first] }
    if (mode === 'changed' || (mode === 'drift' && calls)) return { tools:[{ ...first, description:'Changed text' }] }
    if (mode === 'changed-input') return { tools:[{ ...first, inputSchema:{ type:'object' }}] }
    if (mode === 'changed-output') return { tools:[{...second,outputSchema:{type:'object'}}] }
    if (mode === 'wait-list') return new Promise(() => {})
    if (mode === 'same-id') return { tools:[['structured','string'],['count','number']].map(([name,type]) =>
      ({ name, inputSchema, outputSchema:{ $id:'https://example.com/result', type:'object', properties:{ result:{ type } } } })) }
    return params?.cursor === 'next' ? {tools:[second]} :
      {tools:[first,{ name:'hidden', inputSchema, annotations:{readOnlyHint:true} }], nextCursor:'next'}
  })
  server.server.setRequestHandler('tools/call', ({params}) => {
    record('call ' + params.name)
    calls++
    const label=params.arguments.label
    if (mode === 'session' && label === 'pause') return new Promise(() => {})
    if (mode === 'session' && label === 'disconnect') process.exit(0)
    if (mode === 'session' && label === 'refuse') return { isError:true,content:[{type:'text',text:'Refused'}] }
    const text = text => ({type:'text',text})
    if (mode === 'asset') return {content:[text(readFileSync(join(process.env.ILSON_ASSETS,'approved.exr'),'utf8'))]}
    if (mode === 'fail') return { isError:true,content:label === 'mute' ? [] : [text(label === 'long' ? 'first ' + 'x'.repeat(20000) + ' last' : 'No such run: ' + label)] }
    if (mode === 'throw') throw new Error('No such run: ' + label)
    if (mode === 'image') return { content:[text('discard'),{type:'image',data:'AA==',mimeType:'image/png'}] }
    if (mode === 'png') {
      const png = {type:'image',data:readFileSync('sample.png','base64'),mimeType:'image/png',_meta:{internal:'private'}}
      return {content:label==='mixed' ? [text('caption'),png,png] : [png]}
    }
    if (mode === 'empty') return {content:[]}
    if (mode === 'escaped') return {content:[text(String.fromCharCode(92).repeat(390000))]}
    if (mode === 'large') return {content:[text('q'.repeat(1100000))]}
    if (mode === 'delay') return new Promise(() => {})
    if (mode === 'home') return {content:[text(JSON.stringify(
      ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP'].map(k=>process.env[k])
    ))]}
    if (mode === 'environment') return {content:[text(JSON.stringify({
      sentinel:!!process.env.ILSON_FIXTURE_MARKER, profile:!!process.env.USERPROFILE, systemCa:process.env.NODE_USE_SYSTEM_CA,
      extra:process.argv.slice(4), cwd:process.cwd(),
    }))]}
    if (mode === 'session') return {content:[text(label + ':' + calls)]}
    if (params.name === 'count') return {content:[],structuredContent:{result:Number(label) || label}}
    if (params.name === 'structured') {
      return {content:[text('fallback')],structuredContent:{result:mode==='bad-output'? 123 : label}}
    }
    return {content:[text('value'),text(label)]}
  })
  await server.connect(new StdioServerTransport())
}

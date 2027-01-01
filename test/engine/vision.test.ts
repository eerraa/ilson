import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { prepare, registration } from '../../src/catalog.ts'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
import { uiDiff } from '../../src/worker/ui-diff.ts'
import { engine } from './fixture.ts'

function png(width: number, height: number) {
  function chunk(name: string, bytes: Buffer) {
    const frame = Buffer.alloc(bytes.length + 12)
    frame.writeUInt32BE(bytes.length)
    frame.write(name,4)
    bytes.copy(frame,8)
    frame.writeUInt32BE(crc32(frame.subarray(4,-4)),frame.length-4)
    return frame
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height,4)
  header[8] = 8
  header[9] = 2
  const pixels = Buffer.alloc((width * 3 + 1) * height,128)
  for (let row=0;row<height;row++) pixels[row*(width*3+1)] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels,{level:0})),chunk('IEND',Buffer.alloc(0))])
}

test('large PNGs shrink before the journal, preserve aspect and obey the combined budget', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const cwd = join(f.root,'large')
  mkdirSync(cwd)
  const original = png(1200,800)
  const path = join(cwd,'sample.png')
  writeFileSync(path,original)
  const {json,digest} = await prepare({mcp:[{namespace:'ui',summary:'Large',command:process.execPath,
    cwd,args:[join(import.meta.dirname,'../mcp-stdio.fixture.mjs'),'synthetic-stdio','png'],reuse:true,
    png:true,pngMaxEdge:600,tools:['read-text']}]})
  const file = join(f.root,'reviewed.json')
  writeFileSync(file,json)
  await f.run(...registration(c.connection,'vision',file,digest))
  const a = await c.add('viewer',['--catalog','vision'])
  const script = 'const r=await tools.mcp__ui__read_text({op:"shot",input:{label:"mixed"}});' +
    'if(r.error)return r; for(const p of r.images)image(p);return r.job'
  const reply = await c.rpc('tools/call',{name:'pc_code',arguments:{agent:a.agent,script}})
  assert.equal(reply.content.length,3,reply.content[0].text.slice(0,250))
  for (const p of reply.content.slice(1)) {
    const b=Buffer.from(p.data,'base64')
    assert.equal(b.readUInt32BE(16),600)
    assert.equal(b.readUInt32BE(20),400)
  }
  assert.ok((await a.ok('pc_job',{op:'shot'})).totalBytes < 1024*1024)
  assert.deepEqual(readFileSync(path),original)
})

test('opted-in catalog PNGs survive job paging and arrive as separate MCP blocks', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const cwd = join(f.root,'desktop')
  mkdirSync(cwd)
  const image = png(210,150)
  writeFileSync(join(cwd,'sample.png'),image)
  const {json,digest} = await prepare({mcp:[{namespace:'ui',summary:'Fixture',command:process.execPath,
    cwd,args:[join(import.meta.dirname,'../mcp-stdio.fixture.mjs'),'synthetic-stdio','png'],reuse:true,
    png:true,tools:['read-text']}]})
  const path = join(f.root,'reviewed.json')
  writeFileSync(path,json)
  await f.run(...registration(c.connection,'vision',path,digest))
  const a = await c.add('tester',['--commands','named','--program','catalog-vision'])
  const run = (script:string)=>c.rpc('tools/call',{name:'pc_code',arguments:{agent:a.agent,script}})
  const source = 'const r=await tools.mcp__ui__read_text({op:"shot",input:{label:"mixed"}});' +
    'if(r.error)return r; text(r.value); image(r.images[0]); text("next"); image(r.images[1]); return r.job'
  const reply = await run(source)
  const body = JSON.parse(reply.content[0].text)
  assert.equal(reply.content.length,3,JSON.stringify(body).slice(0,400))
  assert.equal(body.output,'caption\n[image 1]\nnext\n[image 2]')
  assert.ok(body.calls.some((c:{tool:string})=>c.tool==='pc_job'))
  for (const block of reply.content.slice(1)) {
    assert.deepEqual(block,{type:'image',mimeType:'image/png',data:image.toString('base64')})
  }
  assert.doesNotMatch(reply.content[0].text,/iVBOR|base64|private/)
  const replay = await run(source)
  assert.equal(JSON.parse(replay.content[0].text).value,body.value)
  assert.deepEqual(replay.content.slice(1),reply.content.slice(1))
  assert.equal(readFileSync(join(cwd,'events.txt'),'utf8').match(/call read-text/g)?.length,1)
  const single = await run('const r=await tools.mcp__ui__read_text({op:"only",input:{label:"png"}}); image(r.images[0]); return r.value')
  assert.equal(JSON.parse(single.content[0].text).value,null)
  assert.equal(single.content.length,2)
  await f.run('grant','end',c.connection,a.agent)
  const ended = await run(source)
  assert.equal(ended.content.length,1)
  assert.equal(JSON.parse(ended.content[0].text).error.code,'denied')
})

test('a picture file reaches a read-only agent directly and from a script, never as text', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('viewer', [])
  const call = (name: string, args: object) => c.rpc('tools/call', { name, arguments: { agent: a.agent, ...args } })
  const file = png(210, 150)
  writeFileSync(join(f.project, 'view.png'), file)
  const { content, isError } = await call('pc_view', { path: 'view.png' })
  assert.equal(isError, false)
  assert.deepEqual(content.map((block: { type: string }) => block.type), ['text', 'image'])
  const seen = JSON.parse(content[0].text)
  assert.deepEqual([seen.width, seen.height, seen.shown], [210, 150, { width: 210, height: 150 }])
  assert.doesNotMatch(content[0].text, /iVBOR|"data"/)
  const { data, info } = await sharp(Buffer.from(content[1].data, 'base64')).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height, data[0]], [210, 150, 128])

  // Four noisy renders, each far over the budget of a whole script. All of them arrive.
  const width = 1800, height = 1200
  const names = ['front.png', 'side.png', 'top.png', 'iso.png']
  for (const name of names)
    writeFileSync(join(f.project, name), await sharp(randomBytes(width * height * 3).map(v => 100 + (v >> 3)), { raw: { width, height, channels: 3 } }).png().toBuffer())
  const script = 'const seen = []; for (const path of ' + JSON.stringify(names) + ') { const r = await tools.pc_view({path});' +
    ' if (r.error) return r.error; image(r.images[0]); const {images, ...rest} = r; seen.push({...rest, images: images.map(i => ({...i, data: "x"}))}) } return seen'
  const four = await call('pc_code', { script })
  const body = JSON.parse(four.content[0].text)
  assert.equal(four.content.length, 5, four.content[0].text.slice(0, 300))
  assert.ok(four.content.slice(1).every((block: { mimeType: string }) => block.mimeType === 'image/jpeg'))
  assert.ok(four.content.slice(1).reduce((n: number, block: { data: string }) => n + block.data.length, 0) <= 1024 * 1024)
  for (const value of body.value) assert.equal(fileOutputs.pc_view.parse(value).width, width)
  assert.deepEqual(body.images.map((i: { width: number }) => i.width), body.value.map((v: { shown: { width: number } }) => v.shown.width))
  assert.equal(body.output, '[image 1]\n[image 2]\n[image 3]\n[image 4]')

  const refused = await call('pc_view', { path: 'test.txt' })
  assert.equal(refused.isError, true)
  assert.equal(refused.content.length, 1)
  assert.equal(JSON.parse(refused.content[0].text).error.code, 'unsupported')
  await f.run('grant', 'end', c.connection, a.agent)
  const ended = await call('pc_view', { path: 'view.png' })
  assert.deepEqual([ended.content.length, JSON.parse(ended.content[0].text).error.code], [1, 'denied'])
})

test('oversized text does not clip images or duplicate them into saved output, failures emit no images',async t=>{
  const f=await engine(t,{answerBytes:1024})
  const c=await f.connect()
  const a=await c.add('viewer',[])
  const run=(script:string)=>c.rpc('tools/call',{name:'pc_code',arguments:{agent:a.agent,script}})
  const b=png(20,25)
  const draw='image("data:image/png;base64,'+b.toString('base64')+'");'
  const clipped=await run(draw+'return "x".repeat(5000)')
  const page=JSON.parse(clipped.content[0].text)
  assert.ok(page.truncated)
  assert.equal(clipped.content[1].data,b.toString('base64'))
  const saved=await a.ok('pc_code',{script:'return (await readResult("'+page.scriptOutput+'")).output'})
  assert.equal(saved.value,'[image 1]')
  b[47]=b[47]! ^ 1
  for(const [script,code] of [[draw+'throw Error("no")','script_error'],[draw.repeat(5),'too_large'],
    ['image("data:image/png;base64,'+b.toString('base64')+'")','invalid']] as const){
    const reply=await run(script)
    assert.equal(reply.content.length,1)
    assert.equal(JSON.parse(reply.content[0].text).error.code,code)
    assert.doesNotMatch(reply.content[0].text,/iVBOR/)
  }
})

function snapshot(id:string, name:string, count=80) {
  const children=Array.from({length:count},(_,i)=>({role:'button',name:i===3?name:'row '+i,ref_id:'@'+id+':e'+i}))
  return {ok:true,data:{app:'Sample',window:{id:'w1',title:'Fixture'},snapshot_id:id,complete:true,tree:{role:'window',children}}}
}
test('diff ignores ref churn, preserves current targets and refuses unrelated or incomplete baselines',async t=>{
  const before=snapshot('old','before')
  const after=snapshot('new','after',79)
  const diff=uiDiff(after,before)
  assert.deepEqual(diff.rows,[{path:'0.3',name:'after',role:'button',ref:'@new:e3'}])
  assert.deepEqual(diff.removed,['0.79'])
  assert.deepEqual(uiDiff(snapshot('again','before'),before).rows,[])
  assert.equal(uiDiff(after,{ok:false}).error?.code,'invalid')
  assert.equal(uiDiff(after,{...before.data,complete:false}).full,true)
  assert.equal(uiDiff(after,{...before.data,window:{id:'w2'}}).full,true)
  assert.equal(uiDiff(after,{...before.data,window:{id:'w1',process_instance:'other'}}).full,true)
  const changed = snapshot('new','before')
  Object.assign(changed.data.tree.children[1]!,{available_actions:['Click']})
  assert.deepEqual(uiDiff(changed,before).rows?.map(row=>row.path),['0.1'])
  const a=await (await (await engine(t)).connect()).add('ui',[])
  await a.ok('pc_code',{script:'store("last",'+JSON.stringify(before)+')'})
  const r=await a.ok('pc_code',{script:'return await uiDiff('+JSON.stringify(after)+',load("last"))'})
  assert.deepEqual(r.value,diff)
  t.diagnostic('full / diff JSON bytes: '+Buffer.byteLength(JSON.stringify(after))+' / '+Buffer.byteLength(JSON.stringify(diff)))
})

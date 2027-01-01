// Per-script bindings for the policy worker. Do not start MCP servers for
// discovery. Only a real catalog invocation goes through the command launcher.
import { lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homePath } from '../home.ts'
import { skillRevisions } from '../local-skills.ts'
import { enabledServers } from '../local-mcp.ts'
import type { SyncSettings } from '../core/sync-store.ts'
import { formatManifest } from '../core/catalog.ts'
import { bridge, entriesOf, maxManifest, readManifest, type Manifest } from './catalog-binding.ts'
import type { CatalogEntry, ServerSource } from './catalog-types.ts'
import { buildCatalog, catalogNameKey, memberName, spokenName } from './catalog-discovery.ts'
import { clip, firstSentence, redact } from './catalog-lookup.ts'
import { prepareSkills, reviewSkills, type SkillBundle } from './skill-runtime.ts'
import { size, type Config } from './protocol.ts'

const pinned = new Map<string,{revision:string,bundle:SkillBundle}>()

// What an MCP client on Windows hands to a server: the owner's user folder and the places of programs, no other variable.
// The launcher starts the bridge without them, so a server that may use the owner's user folder needs them back.
export const userVariables = ['APPDATA','COMSPEC','HOMEDRIVE','HOMEPATH','LOCALAPPDATA','PATH','PATHEXT','PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMW6432','SYSTEMDRIVE','SYSTEMROOT','TEMP','USERNAME','USERPROFILE','WINDIR']
const userEnvironment = () => Object.fromEntries(userVariables.flatMap(key => process.env[key] ? [[key,process.env[key]]] : []))

async function installedSkills(excluded:Set<string>, namespace:string) {
  const root=join(homePath(),'skills')
  const selected = skillRevisions().filter(s=>s.enabled && !excluded.has(s.name))
  const byName=new Map<string,SkillBundle|null>()
  for (const {name,revision} of selected) {
    const id=catalogNameKey(name)
    if (!id) continue
    try {
      const key=join(root,name)
      const cached=pinned.get(key)
      let bundle:SkillBundle
      if (cached && cached.revision===revision && cached.bundle.entries[0]?.namespace===namespace) bundle=cached.bundle
      else {
        bundle=await prepareSkills({root,namespace,skills:[name]})
        reviewSkills(bundle,true)
        if (pinned.size>=1024) pinned.clear()
        pinned.set(key,{revision,bundle})
      }
      // Keep neither spelling of an ambiguous tool; do not drop unrelated skills with it.
      byName.set(id,byName.has(id)?null:bundle)
    } catch { /* an invalid skill must not make the other groups unavailable */ }
  }
  let combined:SkillBundle|undefined
  for (const bundle of byName.values()) {
    if (!bundle) continue
    if (!combined) combined={...bundle,skills:[],entries:[]}
    if (combined.rootId!==bundle.rootId) return
    combined.entries.push(...bundle.entries)
    combined.skills.push(...bundle.skills)
  }
  return combined
}

// A selected tool without a stored declaration is available by name. Query its
// live schema only on request. For "all tools" the server supplies the names too.
function liveServer(source:ServerSource):Manifest|undefined {
  const {namespace,summary}=source
  const selected=source.tools ?? []
  const byName=new Map<string,ServerSource['tools'][number]|null>()
  for (const tool of selected) {
    const key=catalogNameKey(typeof tool==='string'?tool:tool.name)
    if (key) byName.set(key,byName.has(key)?null:tool)
  }
  const tools=[...byName.values()].filter(t=>t!==null)
  // An empty allowlist means all server tools. Never turn an unusable selection into that.
  if (selected.length && !tools.length) return
  const names=tools.map(t=>typeof t==='string'?t:t.name)
  let list='list_tools'
  while (byName.has(catalogNameKey(list))) list='ilson_'+list
  const entries:CatalogEntry[]=names.map(name=>({namespace,summary,name,
    description:name+'. Get the current input schema from '+list+' first.',inputSchema:{type:'object'}}))
  entries.push({namespace,summary,name:list,description:'List enabled MCP tools, descriptions and input schemas. Use input {}.',
    inputSchema:{type:'object',additionalProperties:false}})
  const invoke=names.length?undefined:'call_tool'
  if (invoke) entries.push({namespace,summary,name:invoke,
    description:'Call a tool returned by list_tools. Use input {name, arguments}.',
    inputSchema:{type:'object',required:['name','arguments'],additionalProperties:false,
      properties:{name:{type:'string'},arguments:{type:'object'}}}})
  return {format:1,bundles:[],servers:[{source:{...source,tools},entries,live:{list,invoke}}]}
}

// What one connection gets now: the owner's switched-on servers, and their skills in a group whose name no server uses.
async function selection(settings:SyncSettings) {
  let servers:{source:ServerSource,manifest:Manifest}[]=[], skills:SkillBundle|undefined
  if (settings.mcpMode!=='off') {
    try {
      servers=enabledServers(new Set(settings.excludeMcp)).flatMap(({source,reviewed})=>{
        const manifest=reviewed ?? liveServer(source)
        return manifest ? [{source,manifest}] : []
      })
    } catch { /* unreadable settings offer nothing */ }
  }
  if (settings.skillMode!=='off') {
    try {
      let namespace='skills'
      while (servers.some(s=>s.source.namespace===namespace)) namespace='pc_'+namespace
      skills=await installedSkills(new Set(settings.excludeSkills),namespace)
    } catch { /* unreadable settings offer nothing */ }
  }
  return {servers,skills}
}

// A model opens a skill only when it knows of it. Local agents start with such a list, so the tool description carries one:
// a line per skill, shorter lines for many skills, and never more than indexChars in all.
// A skill may ask for more than a task allows. Agents stopped there, so the list says to go on without it.
// Servers come as names alone: without them a task that names one sends the model looking for a folder or a program.
const indexChars=1500
// Ilson's own folders are closed to the file tools, its documents too, so an agent learns of this command only here.
const setup='"'+process.execPath+'" "'+join(import.meta.dirname,'../setup.ts')+'"'
const adding='\nIf the task needs a skill or MCP server that Ilson lacks, you can add it yourself: run & '+setup+' --help in PowerShell. '+
  'Change or remove existing ones only if the owner asks.'
export async function catalogIndex(settings:SyncSettings) {
  const {servers,skills}=await selection(settings)
  const names=servers.map(s=>s.source.namespace)
  return (names.length ? '\nMCP servers the owner switched on for this PC: '+clip(names.join(', '),600)+
    '. A task that names one means this server: await findTools({namespace:"'+names[0]+'",limit:20}) lists its tools.' : '')+adding+skillLines(skills)
}
function skillLines(skills:SkillBundle|undefined) {
  if (!skills?.entries.length) return ''
  const {entries}=skills, {namespace}=entries[0]!
  const group='mcp__'+namespace+'__'
  const lines=(chars:number)=>entries.map(e=>'\n- '+memberName(e.name)+': '+clip(redact(firstSentence(spokenName(e.name,e.description))),chars))
  const length=(all:string[])=>all.reduce((sum,line)=>sum+line.length,0)
  let chars=200
  while (chars>40 && length(lines(chars))>indexChars) chars-=10
  const shown=lines(chars)
  let left=0
  while (length(shown)>indexChars) left++, shown.pop()
  return '\nSkills the owner switched on for this PC. If the task names one or clearly fits its line, read it before you start and follow it: ' +
    'await tools.'+group+'<name>({op,input:{}}) returns value.text and the files it refers to. ' +
    'If the task does not allow what a skill asks for, do the task without it and say so.'+shown.join('') +
    (left ? '\n- '+left+' more: await findTools({namespace:"'+namespace+'",limit:20})' : '')
}

export async function syncedPrograms(stateDir:string,settings:SyncSettings) {
  const programs:Config['programs']=[]
  const entries:CatalogEntry[]=[]
  let bytes=0
  function attach(manifest:Manifest) {
    const pack=formatManifest(manifest)
    const extra=entriesOf(manifest)
    const cost=size(extra)
    if (bytes+cost>maxManifest || entries.length+extra.length>1024) return
    // Validate normalized names before attaching a group to the shared namespace.
    buildCatalog([],entries.concat(extra),'')
    const name='catalog-sync-'+pack.digest.slice(0,32)
    const file=join(stateDir,name+'.json')
    if (lstatSync(file,{throwIfNoEntry:false})) readManifest(file,pack.digest)
    else writeFileSync(file,pack.json,{flag:'wx',mode:0o600})
    const own=manifest.servers.some(s=>'command' in s.source && s.source.isolatedHome===false)
    programs.push({name,path:process.execPath,args:[bridge,file,pack.digest],...(own && {env:userEnvironment()})})
    entries.push(...extra)
    bytes+=cost
  }
  const {servers,skills}=await selection(settings)
  try { if (skills) attach({format:2,servers:[],bundles:[skills]}) } catch { /* skills that do not fit together */ }
  for (const {manifest} of servers) {
    try { attach(manifest) } catch { /* damaged or conflicting server */ }
  }
  return programs
}

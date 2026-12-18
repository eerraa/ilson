// Per-script bindings for the policy worker. Do not start MCP servers for
// discovery. Only a real catalog invocation goes through the command launcher.
import { lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homePath } from '../home.ts'
import { skillRevisions } from '../local-skills.ts'
import { enabledServers } from '../local-mcp.ts'
import type { SyncSettings } from '../sync-store.ts'
import { formatManifest } from '../catalog.ts'
import { bridge, entriesOf, maxManifest, readManifest, type Manifest } from './catalog-binding.ts'
import type { CatalogEntry, ServerSource } from './catalog-types.ts'
import { buildCatalog } from './catalog-discovery.ts'
import { prepareSkills, reviewSkills, type SkillBundle } from './skill-runtime.ts'
import { size, type Config } from './protocol.ts'

const pinned = new Map<string,{revision:string,bundle:SkillBundle}>()

async function installedSkills(excluded:Set<string>, namespace:string) {
  const root=join(homePath(),'skills')
  const selected = skillRevisions().filter(s=>s.enabled && !excluded.has(s.name))
  let combined:SkillBundle|undefined
  for (const {name,revision} of selected) {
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
      if (!combined) combined={...bundle,skills:[],entries:[]}
      if (combined.rootId!==bundle.rootId) return
      combined.entries.push(...bundle.entries)
      combined.skills.push(...bundle.skills)
    } catch { /* an invalid skill must not make the other groups unavailable */ }
  }
  return combined
}

// A selected tool without a stored declaration is available by name. Query its
// live schema only on request. For "all tools" the server supplies the names too.
function liveServer(source:ServerSource):Manifest {
  const {namespace,summary}=source
  const tools=source.tools ?? []
  const names=tools.map(t=>typeof t==='string'?t:t.name)
  let list='list_tools'
  while (names.includes(list)) list='ilson_'+list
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
    programs.push({name,path:process.execPath,args:[bridge,file,pack.digest]})
    entries.push(...extra)
    bytes+=cost
  }
  let servers:ReturnType<typeof enabledServers>=[]
  if (settings.mcpMode!=='off') {
    try { servers=enabledServers(new Set(settings.excludeMcp)) } catch { /* unreadable settings offer nothing */ }
  }
  if (settings.skillMode!=='off') {
    try {
      let namespace='skills'
      while (servers.some(s=>s.source.namespace===namespace)) namespace='pc_'+namespace
      const bundle=await installedSkills(new Set(settings.excludeSkills),namespace)
      if (bundle) attach({format:2,servers:[],bundles:[bundle]})
    } catch { /* unreadable settings offer nothing */ }
  }
  for (const {source,reviewed} of servers) {
    try { attach(reviewed ?? liveServer(source)) } catch { /* damaged or conflicting server */ }
  }
  return programs
}

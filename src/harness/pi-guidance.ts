import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from '@earendil-works/pi-coding-agent'

type Guidance = { promptSnippet: string, promptGuidelines: string[] }

function guide(promptSnippet: string, ...promptGuidelines: string[]): Guidance {
  return { promptSnippet, promptGuidelines }
}

// Pi 1.10.0 metadata only. Never pass a workspace path or expose the local executors.
const cwd = '/__ilson_prompt_only__'
function fileGuide({ promptSnippet, promptGuidelines = [] }: Partial<Guidance>, fields: string) {
  if (!promptSnippet) throw new Error('Missing Pi file prompt')
  const rules = promptGuidelines.map(line => line
    .replace(/\bUse (read|edit|write)\b/g, 'Use pc_$1')
    .replace(' instead of cat or sed', '')
    .replaceAll('oldText', 'old').replaceAll('newText', 'new')
    .replace('Each edits[].old must exactly and uniquely match', 'By default, each edits[].old must uniquely match')
    .replace('new files or complete rewrites', 'new files, complete rewrites or appends'))
  return guide(promptSnippet, ...rules, fields)
}

export function piGuidance(name: string): Guidance {
  switch (name) {
    case 'pc_read':
      return fileGuide(createReadToolDefinition(cwd),
        'Supply a relative path for UTF-8 text or a directory. Check folder and available access at . against the assignment. Pass nextCursor as cursor until null.')
    case 'pc_view':
      return guide('Look at a picture file',
        'Use pc_view for renders, screenshots and drawings. Give x, y, width and height in pixels of the file to enlarge a part.')
    case 'pc_edit':
      return fileGuide(createEditToolDefinition(cwd),
        'Supply a fresh op, the original version as base and replacements in edits[].new. Use exact:true for verbatim line endings.')
    case 'pc_write':
      return fileGuide(createWriteToolDefinition(cwd),
        'Supply a fresh op, content and mode. Omit base for create; supply the current version as base for replace or append.')
    case 'pc_glob':
      return guide('Find files by glob pattern',
        'Paths in files are root-relative. Follow nextCursor even on empty pages.')
    case 'pc_grep':
      return guide('Search file contents line by line',
        'Use literal:false for regex. Check matches and incomplete on each page; follow nextCursor until null.')
    case 'pc_code':
      return guide('Combine granted tools in async JavaScript',
        'Use listGroups() and findTools() for granted skills and MCP tools, api(name) for details. Await dependencies, check each result.error?.code and return a short summary.')
    case 'pc_exec':
      return guide('Run an approved program',
        'Use program and args with a fresh op. Include check inputs in track. Keep op and arguments unchanged on retry. Rebuild after edits with a fresh op and declare outputs in produces.')
    case 'pc_job':
      return guide('Inspect jobs and collect output',
        'Select by job or op. Follow nextCursor while running or more is true, then check status and code. Verify tracked inputs and outputs still match.')
    default:
      throw new Error('Unknown Ilson tool')
  }
}

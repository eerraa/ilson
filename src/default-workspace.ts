import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, win32 } from 'node:path'

// A dedicated, user-visible empty folder for a new connection that was paired without a project folder.
// %USERPROFILE%\Ilson\Workspaces\<label>-<request suffix>. Preview only proposes; apply creates it once.
const parents = ['Ilson', 'Workspaces']
const drivePath = /^[a-z]:\\/i
// Device names Windows resolves in any folder, also with an extension or trailing spaces and dots.
const reserved = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|(com|lpt)[0-9¹²³])$/i

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('workspace')
}

// The profile folder from the process (USERPROFILE on Windows), in its canonical spelling.
export function workspaceHome() {
  const home = homedir()
  check(home && win32.isAbsolute(home) && drivePath.test(home) && !home.includes('\0'))
  const canonical = realpathSync.native(home)
  check(drivePath.test(canonical) && lstatSync(canonical).isDirectory())
  return canonical
}

// Letters, digits, '-' and '_' from the label; everything else becomes a single '-'. Never empty, never a device name.
export function workspaceName(label: string, requestKey: string, attempt = 0) {
  let base = label.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/-{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '')
  base = [...base].slice(0, 40).join('').replace(/[-_]+$/, '')
  if (!base || reserved.test(base)) base = 'connection'
  const suffix = createHash('sha256').update('workspace\0' + requestKey).digest('hex').slice(0, 8)
  const name = base + '-' + suffix + (attempt ? '-' + (attempt + 1) : '')
  check(!reserved.test(name.split('.')[0]!.trimEnd()) && !/[. ]$/.test(name))
  return name
}

// An existing ancestor must be a plain folder in its own canonical spelling: no link, junction or mount point.
// A different letter case of the same name is taken as it is on disk. Returns undefined when it does not exist.
function plainFolder(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  check(stat.isDirectory() && !stat.isSymbolicLink())
  const canonical = realpathSync.native(path)
  check(canonical.toUpperCase() === path.toUpperCase() && dirname(canonical) === dirname(path))
  return canonical
}

export type WorkspaceProposal = { path: string, root: string, missing: string[] }

// Read-only. Picks the first name for this request that does not exist yet; an existing folder is never reused.
export function proposeWorkspace(label: string, requestKey: string): WorkspaceProposal {
  const home = workspaceHome()
  const missing: string[] = []
  let root = home
  for (const name of parents) {
    root = join(root, name)
    const existing = missing.length ? undefined : plainFolder(root)
    if (existing) root = existing
    else missing.push(root)
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    const path = join(root, workspaceName(label, requestKey, attempt))
    check(parse(path).root === parse(home).root && path.length < 240)
    if (missing.length || !lstatSync(path, { throwIfNoEntry: false })) return { path, root, missing }
  }
  throw new Error('workspace')
}

// Apply only, after every approval check. Creates the missing parents and the leaf without reusing anything,
// then confirms that each is a plain folder at exactly the reviewed path. Returns an undo for failures later in
// the same apply, which removes only the empty folders created here.
export function createWorkspace(proposal: WorkspaceProposal) {
  const created: string[] = []
  const undo = () => {
    for (const path of created.reverse()) try { rmdirSync(path) } catch {}
    created.length = 0
  }
  try {
    for (const path of proposal.missing) {
      mkdirSync(path)
      created.push(path)
    }
    for (const path of [dirname(proposal.root), proposal.root]) check(plainFolder(path) === path)
    mkdirSync(proposal.path)
    created.push(proposal.path)
    check(plainFolder(proposal.path) === proposal.path)
  } catch (error) {
    undo()
    throw error
  }
  return undo
}

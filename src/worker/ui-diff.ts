type Item = Record<string, unknown>
function object(v: unknown): v is Item {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// Compare visible, actionable fields only. Row keys describe positions, never
// action targets. Snapshot refs expire and are deliberately excluded from equality.
function index(value: unknown) {
  const envelope = typeof value === 'string' ? JSON.parse(value) : value
  if (!object(envelope) || envelope.ok === false) throw new Error()
  const data = envelope.data ?? envelope
  if (!object(data) || !object(data.tree)) throw new Error()
  const window = object(data.window) ? data.window : {}
  const id = window.id
  const scope = JSON.stringify([data.app, id, window.process_instance, data.surface, data.root])
  const rows = new Map<string, { fields: Item, ref?: string }>()
  let partial = data.complete !== true || !!data.truncated
  function visit(node: Item, path: string, depth: number) {
    if (depth > 64 || rows.size >= 8192 || typeof node.role !== 'string') throw new Error()
    const fields: Item = { role: node.role }
    for (const key of ['name','value','description','states','selected','enabled','checked','focused',
      'expanded','row_count','column_count','children_count','bounds','native_id','available_actions']) {
      if (node[key] !== undefined && node[key] !== null && node[key] !== '') fields[key] = node[key]
    }
    const ref = typeof node.ref_id === 'string' ? node.ref_id : undefined
    rows.set(path, { fields, ref })
    const children = node.children ?? []
    if (!Array.isArray(children)) throw new Error()
    if (node.truncated || (typeof node.children_count === 'number' && node.children_count > children.length)) partial = true
    children.forEach((child, i) => {
      if (!object(child)) throw new Error()
      visit(child, path + '.' + i, depth + 1)
    })
  }
  visit(data.tree, '0', 0)
  return { id, scope, rows, partial, snapshot: data.snapshot_id, title: window.title }
}

export function uiDiff(current: unknown, previous?: unknown) {
  try {
    const now = index(current)
    const prior = previous == null ? undefined : index(previous)
    const compare = prior && now.id && now.scope === prior.scope && !now.partial && !prior.partial ? prior : undefined
    const rows = []
    for (const [path, {fields, ref}] of now.rows) {
      const before = compare?.rows.get(path)
      if (before && !!before.ref === !!ref && JSON.stringify(before.fields) === JSON.stringify(fields)) continue
      rows.push({ path, ...fields, ...(ref && { ref }) })
    }
    const removed = compare ? [...compare.rows.keys()].filter(key => !now.rows.has(key)) : []
    return { full: !compare, partial: now.partial, window: now.id, title: now.title, snapshot: now.snapshot,
      total: now.rows.size, rows, removed }
  } catch {
    return { error: { code: 'invalid', message: 'Expected bounded agent-desktop snapshot data with a tree.' } }
  }
}

import { join } from 'node:path'

export const bridge = join(import.meta.dirname, 'catalog-bridge.ts')
export const catalogLabel = /^[a-z][a-z0-9-]{0,39}$/

// A registered name alone does not make an arbitrary executable a catalog.
export function isCatalogProgram(p: { name: string, path: string, args: string[] }) {
  return p.name.startsWith('catalog-') && catalogLabel.test(p.name.slice(8)) &&
    p.path === process.execPath && p.args.length === 3 && p.args[0] === bridge &&
    !!p.args[1] && /^[a-f0-9]{64}$/.test(p.args[2]!)
}

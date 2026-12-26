import { z } from 'zod'
import { catalogLabel } from '../worker/catalog-program.ts'

// Persisted item.json written by the catalog and read by the local MCP library.
export const libraryItem = z.strictObject({
  label:z.string().regex(catalogLabel), kind:z.enum(['skills','mcp']), created:z.int().positive(),
  count:z.int().positive(), digest:z.string().regex(/^[a-f0-9]{64}$/),
})

import type { DatabaseSync } from 'node:sqlite'

export function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
}

export function hasColumn(db: DatabaseSync, table: string, column: string) {
  return !!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column)
}

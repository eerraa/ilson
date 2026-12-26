import type { DatabaseSync } from 'node:sqlite'

export function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
}

export function hasColumn(db: DatabaseSync, table: string, column: string) {
  return !!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column)
}

// The one place that gives a column to a table an installed state.db already has. The base tables in
// state.ts and the managed tables keep their first definition. A new database gets the same additions
// right after creating its tables, so both end up alike and no connection or grant is ever recreated.
//
// - Only add. The definition is nullable or has a constant default, as SQLite requires.
// - user_version stays 5: an earlier version can still open the file after a rollback.
// - Append at the end and never edit or remove an entry that was released.
// - A table made on first use elsewhere (policies, sync, tasks) needs addColumns() after its creation too.
export type Column = { table: string, name: string, definition: string }
export const addedColumns: Column[] = []

// Tables that do not exist yet are left out: whoever creates them adds their columns.
export function missingColumns(db: DatabaseSync, columns: readonly Column[] = addedColumns) {
  if (!columns.length || db.prepare('PRAGMA user_version').get()?.user_version !== 5) return []
  return columns.filter(({ table, name }) => {
    const names = db.prepare('SELECT name FROM pragma_table_info(?)').all(table)
    return names.length > 0 && !names.some(row => row.name === name)
  })
}

export function addColumns(db: DatabaseSync, columns: readonly Column[] = addedColumns) {
  if (!db.isTransaction) throw new Error('No open transaction')
  for (const { table, name, definition } of missingColumns(db, columns))
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
}

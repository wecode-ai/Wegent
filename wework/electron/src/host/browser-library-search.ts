import type { DatabaseSync } from 'node:sqlite'
import { runBrowserStorageTask, writeBrowserStore } from './browser-storage-task.js'

type Library = 'bookmarks' | 'downloads'
export type LibraryCursor = { time: number; id: string; rowid?: number }
const indexes = new WeakMap<DatabaseSync, Map<Library, Promise<void>>>()

export const LIBRARY_SHORT_GRAMS_SUFFIX = '_short_grams'
const SHORT_GRAM_INSERT_CHUNK = 200

export function bookmarkShortTermFields(title: string, url: string, folder: string): string[] {
  return [title, url, folder]
}

/** Extract Unicode code-point 1- and 2-grams for O(log n + limit) short-keyword lookup. */
export function extractShortTerms(fields: readonly string[]): Set<string> {
  const terms = new Set<string>()
  for (const field of fields) {
    if (!field) continue
    const chars = [...field.toLocaleLowerCase()]
    for (let i = 0; i < chars.length; i++) {
      terms.add(chars[i])
      if (i + 1 < chars.length) terms.add(chars[i] + chars[i + 1])
    }
  }
  return terms
}

/** Batch short-gram writes to bound SQLite round trips on main-thread saves. */
export function insertLibraryShortTerms(
  db: DatabaseSync,
  table: Library,
  itemRowid: number,
  terms: Iterable<string>
): void {
  const shortTable = table + LIBRARY_SHORT_GRAMS_SUFFIX
  const pending: string[] = []
  const flush = () => {
    if (!pending.length) return
    const placeholders = pending.map(() => '(?,?)').join(',')
    const values: Array<string | number> = []
    for (const term of pending) values.push(term, itemRowid)
    db.prepare(`INSERT OR IGNORE INTO ${shortTable}(term,item_rowid) VALUES ${placeholders}`).run(
      ...values
    )
    pending.length = 0
  }
  for (const term of terms) {
    pending.push(term)
    if (pending.length >= SHORT_GRAM_INSERT_CHUNK) flush()
  }
  flush()
}

export function syncLibraryShortTerms(
  db: DatabaseSync,
  table: Library,
  itemRowid: number,
  _sortTime: number,
  fields: readonly string[]
): void {
  const shortTable = table + LIBRARY_SHORT_GRAMS_SUFFIX
  if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(shortTable)) return
  db.prepare(`DELETE FROM ${shortTable} WHERE item_rowid=?`).run(itemRowid)
  insertLibraryShortTerms(db, table, itemRowid, extractShortTerms(fields))
}

export function clearLibrarySearchIndexes(db: DatabaseSync, table: Library): void {
  const fts = table + '_search'
  const shortTable = table + LIBRARY_SHORT_GRAMS_SUFFIX
  const legacyShort = table + '_short_terms'
  const legacyTerms = table + '_search_terms'
  const legacySuffixes = table + '_suffixes'
  db.exec(`DROP TRIGGER IF EXISTS ${fts}_insert;
    DROP TRIGGER IF EXISTS ${fts}_delete;
    DROP TRIGGER IF EXISTS ${fts}_update;
    DROP TABLE IF EXISTS ${fts};
    DROP TRIGGER IF EXISTS ${shortTable}_delete;
    DROP TABLE IF EXISTS ${shortTable};
    DROP TRIGGER IF EXISTS ${legacyShort}_delete;
    DROP TABLE IF EXISTS ${legacyShort};
    DROP TRIGGER IF EXISTS ${legacyTerms}_delete;
    DROP TABLE IF EXISTS ${legacyTerms};
    DROP TRIGGER IF EXISTS ${legacySuffixes}_delete;
    DROP TABLE IF EXISTS ${legacySuffixes};`)
  indexes.get(db)?.delete(table)
}

export function buildLibrarySearchIndexes(db: DatabaseSync, table: Library): void {
  const fields = table === 'bookmarks' ? ['title', 'url', 'folder'] : ['fileName']
  const fts = table + '_search'
  const shortTable = table + LIBRARY_SHORT_GRAMS_SUFFIX
  const legacyShort = table + '_short_terms'
  const legacyTerms = table + '_search_terms'
  const legacySuffixes = table + '_suffixes'
  const columns = fields.join(',')
  const old = fields.map(field => 'old.' + field).join(',')
  const fresh = fields.map(field => 'new.' + field).join(',')
  const check = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?')
  if (check.get(legacyShort) || check.get(legacyTerms) || check.get(legacySuffixes)) {
    db.exec(`DROP TRIGGER IF EXISTS ${legacyShort}_delete;
      DROP TABLE IF EXISTS ${legacyShort};
      DROP TRIGGER IF EXISTS ${legacyTerms}_delete;
      DROP TABLE IF EXISTS ${legacyTerms};
      DROP TRIGGER IF EXISTS ${legacySuffixes}_delete;
      DROP TABLE IF EXISTS ${legacySuffixes};`)
  }
  if (!check.get(fts)) {
    const insert = `INSERT INTO ${fts}(rowid,${columns}) VALUES(new.rowid,${fresh});`
    const remove = `INSERT INTO ${fts}(${fts},rowid,${columns}) VALUES('delete',old.rowid,${old});`
    db.exec(`CREATE VIRTUAL TABLE ${fts} USING fts5(${columns},content='${table}',tokenize='trigram');
      CREATE TRIGGER ${fts}_insert AFTER INSERT ON ${table} BEGIN ${insert} END;
      CREATE TRIGGER ${fts}_delete AFTER DELETE ON ${table} BEGIN ${remove} END;
      CREATE TRIGGER ${fts}_update AFTER UPDATE OF ${columns} ON ${table} BEGIN ${remove} ${insert} END;
      INSERT INTO ${fts}(${fts}) VALUES('rebuild');`)
  }
  if (!check.get(shortTable)) {
    db.exec(`CREATE TABLE ${shortTable}(
      term TEXT NOT NULL,
      item_rowid INTEGER NOT NULL,
      PRIMARY KEY(term,item_rowid DESC)) WITHOUT ROWID;`)
    const rows = db.prepare(`SELECT rowid,${columns} FROM ${table}`).iterate()
    for (const row of rows) {
      const values =
        table === 'bookmarks'
          ? bookmarkShortTermFields(
              String(row.title ?? ''),
              String(row.url ?? ''),
              String(row.folder ?? '')
            )
          : [String(row.fileName ?? '')]
      const itemRowid = Number(row.rowid)
      insertLibraryShortTerms(db, table, itemRowid, extractShortTerms(values))
    }
    // Create the reverse lookup index and delete trigger after bulk loading for faster builds and tighter pages.
    db.exec(`CREATE INDEX ${shortTable}_by_rowid ON ${shortTable}(item_rowid);
      CREATE TRIGGER ${shortTable}_delete AFTER DELETE ON ${table} BEGIN DELETE FROM ${shortTable} WHERE item_rowid=old.rowid; END;`)
  }
}

function hasSearchIndexes(db: DatabaseSync, table: Library) {
  const check = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?')
  return Boolean(check.get(table + '_search') && check.get(table + LIBRARY_SHORT_GRAMS_SUFFIX))
}

function ensureIndex(db: DatabaseSync, table: Library) {
  let byTable = indexes.get(db)
  if (!byTable) {
    byTable = new Map()
    indexes.set(db, byTable)
  }
  const pending = byTable.get(table)
  if (pending) return pending
  if (hasSearchIndexes(db, table)) {
    const ready = Promise.resolve()
    byTable.set(table, ready)
    return ready
  }
  const path = db.location()
  if (!path) throw new Error('Browser storage path is unavailable')
  const build = Promise.resolve(
    writeBrowserStore(db, () => runBrowserStorageTask({ kind: 'index', table, path }))
  ).catch(error => {
    byTable?.delete(table)
    throw error
  })
  byTable.set(table, build)
  return build
}

function requireCursorRowid(before: LibraryCursor): number {
  if (typeof before.rowid !== 'number' || !Number.isSafeInteger(before.rowid)) {
    throw new Error('Indexed search pagination requires cursor rowid.')
  }
  return before.rowid
}

/**
 * Return one keyset page without temp B-tree sorting:
 * - empty query: primary time-desc keyset index
 * - 1-2 code points: WITHOUT ROWID short-gram index ordered by item_rowid DESC
 * - 3+ code points: FTS5 trigram native descending rowid index (INDEX 192:M3<)
 */
export async function libraryRows<T extends { id: string }>(
  db: DatabaseSync,
  table: Library,
  columns: string,
  text: string,
  limit: number,
  before?: LibraryCursor
): Promise<T[]> {
  const date = table === 'bookmarks' ? 'updated' : 'startedAtMs'
  const rawQuery = text.trim()
  if (rawQuery.includes('\0')) return []
  if (!rawQuery) {
    if (!before) {
      return db
        .prepare(`SELECT ${columns} FROM ${table} ORDER BY ${date} DESC,id DESC LIMIT ?`)
        .all(limit) as unknown as T[]
    }
    return db
      .prepare(
        `SELECT ${columns} FROM ${table} WHERE (${date},id)<(?,?)
        ORDER BY ${date} DESC,id DESC LIMIT ?`
      )
      .all(before.time, before.id, limit) as unknown as T[]
  }
  while (!hasSearchIndexes(db, table)) {
    await ensureIndex(db, table)
  }
  const qualified = columns
    .split(',')
    .map(col => `t.${col.trim()}`)
    .join(',')
  // FTS5 trigram performs its own ASCII case folding; Unicode case expansion
  // (for example İ -> i + combining dot) must not corrupt the MATCH phrase.
  const query = rawQuery.toLocaleLowerCase()
  if ([...query].length < 3) {
    const shortTable = table + LIBRARY_SHORT_GRAMS_SUFFIX
    if (!before) {
      return db
        .prepare(
          `SELECT ${qualified} FROM ${shortTable} s JOIN ${table} t ON t.rowid=s.item_rowid
          WHERE s.term=?
          ORDER BY s.item_rowid DESC LIMIT ?`
        )
        .all(query, limit) as unknown as T[]
    }
    const cursorRowid = requireCursorRowid(before)
    return db
      .prepare(
        `SELECT ${qualified} FROM ${shortTable} s JOIN ${table} t ON t.rowid=s.item_rowid
        WHERE s.term=? AND s.item_rowid<?
        ORDER BY s.item_rowid DESC LIMIT ?`
      )
      .all(query, cursorRowid, limit) as unknown as T[]
  }
  const fts = table + '_search'
  const match = '"' + rawQuery.replaceAll('"', '""') + '"'
  if (!before) {
    return db
      .prepare(
        `SELECT ${qualified} FROM ${fts} s JOIN ${table} t ON t.rowid=s.rowid
        WHERE ${fts} MATCH ?
        ORDER BY s.rowid DESC LIMIT ?`
      )
      .all(match, limit) as unknown as T[]
  }
  const cursorRowid = requireCursorRowid(before)
  return db
    .prepare(
      `SELECT ${qualified} FROM ${fts} s JOIN ${table} t ON t.rowid=s.rowid
      WHERE ${fts} MATCH ? AND s.rowid<?
      ORDER BY s.rowid DESC LIMIT ?`
    )
    .all(match, cursorRowid, limit) as unknown as T[]
}

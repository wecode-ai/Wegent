import type { DatabaseSync } from 'node:sqlite'
import { runBrowserStorageTask, writeBrowserStore } from './browser-storage-task.js'

type Library = 'bookmarks' | 'downloads'
type Cursor = { time: number; id: string }
const MAX_SHORT_TERM_SOURCE_CHARS = 256
const MAX_SHORT_URL_PATH_CHARS = 64
const indexes = new WeakMap<DatabaseSync, Map<Library, Promise<void>>>()

export function shortTermUrlText(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname.slice(0, MAX_SHORT_URL_PATH_CHARS)}`
  } catch {
    return url.slice(0, MAX_SHORT_TERM_SOURCE_CHARS)
  }
}

export function bookmarkShortTermFields(title: string, url: string, folder: string): string[] {
  return [title, shortTermUrlText(url), folder]
}

export function extractShortTerms(fields: readonly string[]): Set<string> {
  const terms = new Set<string>()
  for (const field of fields) {
    if (!field) continue
    const chars = [...field.toLocaleLowerCase()].slice(0, MAX_SHORT_TERM_SOURCE_CHARS)
    for (let i = 0; i < chars.length; i++) {
      terms.add(chars[i])
      if (i + 1 < chars.length) terms.add(chars[i] + chars[i + 1])
    }
  }
  return terms
}

function hasCurrentShortTermsTable(db: DatabaseSync, shortTable: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${shortTable})`).all() as Array<{ name: string }>
  return cols.some(col => col.name === 'item_rowid')
}

export function syncLibraryShortTerms(
  db: DatabaseSync,
  table: Library,
  itemRowid: number,
  sortTime: number,
  fields: readonly string[]
): void {
  const shortTable = table + '_short_terms'
  if (!hasCurrentShortTermsTable(db, shortTable)) return
  db.prepare(`DELETE FROM ${shortTable} WHERE item_rowid=?`).run(itemRowid)
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${shortTable}(term,sort_time,item_rowid) VALUES(?,?,?)`
  )
  for (const term of extractShortTerms(fields)) {
    insert.run(term, sortTime, itemRowid)
  }
}

export function clearLibrarySearchIndexes(db: DatabaseSync, table: Library): void {
  const index = table + '_search'
  const shortTable = table + '_short_terms'
  db.exec(`DROP TRIGGER IF EXISTS ${index}_insert;
    DROP TRIGGER IF EXISTS ${index}_delete;
    DROP TRIGGER IF EXISTS ${index}_update;
    DROP TABLE IF EXISTS ${index};
    DROP TRIGGER IF EXISTS ${shortTable}_delete;
    DROP TABLE IF EXISTS ${shortTable};`)
  indexes.get(db)?.delete(table)
}

export function buildLibrarySearchIndexes(db: DatabaseSync, table: Library): void {
  const fields = table === 'bookmarks' ? ['title', 'url', 'folder'] : ['fileName']
  const date = table === 'bookmarks' ? 'updated' : 'startedAtMs'
  const index = table + '_search'
  const shortTable = table + '_short_terms'
  const columns = fields.join(',')
  const old = fields.map(field => 'old.' + field).join(',')
  const fresh = fields.map(field => 'new.' + field).join(',')
  const check = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?')
  if (!check.get(index)) {
    const insert = `INSERT INTO ${index}(rowid,${columns}) VALUES(new.rowid,${fresh});`
    const remove = `INSERT INTO ${index}(${index},rowid,${columns}) VALUES('delete',old.rowid,${old});`
    db.exec(`CREATE VIRTUAL TABLE ${index} USING fts5(${columns},content='${table}',tokenize='trigram');
      CREATE TRIGGER ${index}_insert AFTER INSERT ON ${table} BEGIN ${insert} END;
      CREATE TRIGGER ${index}_delete AFTER DELETE ON ${table} BEGIN ${remove} END;
      CREATE TRIGGER ${index}_update AFTER UPDATE OF ${columns} ON ${table} BEGIN ${remove} ${insert} END;
      INSERT INTO ${index}(${index}) VALUES('rebuild');`)
  }
  const shortTableExists = Boolean(check.get(shortTable))
  if (shortTableExists && !hasCurrentShortTermsTable(db, shortTable)) {
    db.exec(`DROP TRIGGER IF EXISTS ${shortTable}_delete;
      DROP TABLE IF EXISTS ${shortTable};`)
  }
  if (!hasCurrentShortTermsTable(db, shortTable)) {
    db.exec(`CREATE TABLE ${shortTable}(
      term TEXT NOT NULL,
      sort_time INTEGER NOT NULL,
      item_rowid INTEGER NOT NULL,
      PRIMARY KEY(term,sort_time DESC,item_rowid DESC)) WITHOUT ROWID;`)
    const insertShort = db.prepare(
      `INSERT OR IGNORE INTO ${shortTable}(term,sort_time,item_rowid) VALUES(?,?,?)`
    )
    const rows = db.prepare(`SELECT rowid,${date},${columns} FROM ${table}`).iterate()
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
      const sortTime = Number(row[date])
      for (const term of extractShortTerms(values)) {
        insertShort.run(term, sortTime, itemRowid)
      }
    }
    // Create the reverse lookup index and delete trigger after bulk loading for faster builds and tighter pages.
    db.exec(`CREATE INDEX ${shortTable}_by_rowid ON ${shortTable}(item_rowid);
      CREATE TRIGGER ${shortTable}_delete AFTER DELETE ON ${table} BEGIN DELETE FROM ${shortTable} WHERE item_rowid=old.rowid; END;`)
  }
}

function hasSearchIndexes(db: DatabaseSync, table: Library) {
  const check = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?')
  return Boolean(
    check.get(table + '_search') && hasCurrentShortTermsTable(db, table + '_short_terms')
  )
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

/** Return only one keyset page using FTS5 trigrams (3+ chars) or the short-term B-tree index (1-2 chars). */
export async function libraryRows<T extends { id: string }>(
  db: DatabaseSync,
  table: Library,
  columns: string,
  text: string,
  limit: number,
  before?: Cursor
): Promise<T[]> {
  const date = table === 'bookmarks' ? 'updated' : 'startedAtMs'
  const query = text.trim().toLocaleLowerCase()
  if (!query) {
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
  if ([...query].length < 3) {
    const shortTable = table + '_short_terms'
    const qualified = columns
      .split(',')
      .map(col => `t.${col.trim()}`)
      .join(',')
    if (!before) {
      return db
        .prepare(
          `SELECT ${qualified} FROM ${shortTable} s JOIN ${table} t ON t.rowid=s.item_rowid
          WHERE s.term=?
          ORDER BY s.sort_time DESC,s.item_rowid DESC LIMIT ?`
        )
        .all(query, limit) as unknown as T[]
    }
    const cursorRow = db.prepare(`SELECT rowid FROM ${table} WHERE id=?`).get(before.id) as
      | { rowid: number }
      | undefined
    if (cursorRow) {
      return db
        .prepare(
          `SELECT ${qualified} FROM ${shortTable} s JOIN ${table} t ON t.rowid=s.item_rowid
          WHERE s.term=? AND (s.sort_time,s.item_rowid)<(?,?)
          ORDER BY s.sort_time DESC,s.item_rowid DESC LIMIT ?`
        )
        .all(query, before.time, Number(cursorRow.rowid), limit) as unknown as T[]
    }
    return db
      .prepare(
        `SELECT ${qualified} FROM ${shortTable} s JOIN ${table} t ON t.rowid=s.item_rowid
        WHERE s.term=? AND s.sort_time<?
        ORDER BY s.sort_time DESC,s.item_rowid DESC LIMIT ?`
      )
      .all(query, before.time, limit) as unknown as T[]
  }
  const index = table + '_search'
  const match = '"' + query.replaceAll('"', '""') + '"'
  if (!before) {
    return db
      .prepare(
        `SELECT ${columns} FROM ${table}
        WHERE rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)
        ORDER BY ${date} DESC,id DESC LIMIT ?`
      )
      .all(match, limit) as unknown as T[]
  }
  return db
    .prepare(
      `SELECT ${columns} FROM ${table} WHERE (${date},id)<(?,?)
      AND rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)
      ORDER BY ${date} DESC,id DESC LIMIT ?`
    )
    .all(before.time, before.id, match, limit) as unknown as T[]
}

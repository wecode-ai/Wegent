import type { DatabaseSync } from 'node:sqlite'
import { runBrowserStorageTask, writeBrowserStore } from './browser-storage-task.js'

type Library = 'bookmarks' | 'downloads'
type Cursor = { time: number; id: string }
const MAX_SHORT_TERM_SOURCE_CHARS = 2048
const indexes = new WeakMap<DatabaseSync, Promise<void>>()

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

export function syncLibraryShortTerms(
  db: DatabaseSync,
  table: Library,
  itemId: string,
  sortTime: number,
  fields: readonly string[]
): void {
  const shortTable = table + '_short_terms'
  if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(shortTable)) return
  db.prepare(`DELETE FROM ${shortTable} WHERE item_id=?`).run(itemId)
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${shortTable}(term,sort_time,item_id) VALUES(?,?,?)`
  )
  for (const term of extractShortTerms(fields)) {
    insert.run(term, sortTime, itemId)
  }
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
  if (!check.get(shortTable)) {
    db.exec(`CREATE TABLE ${shortTable}(
      term TEXT NOT NULL,
      sort_time INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      PRIMARY KEY(term,sort_time DESC,item_id)) WITHOUT ROWID;
      CREATE INDEX ${shortTable}_by_id ON ${shortTable}(item_id);
      CREATE TRIGGER ${shortTable}_delete AFTER DELETE ON ${table} BEGIN DELETE FROM ${shortTable} WHERE item_id=old.id; END;`)
    const insertShort = db.prepare(
      `INSERT OR IGNORE INTO ${shortTable}(term,sort_time,item_id) VALUES(?,?,?)`
    )
    const rows = db.prepare(`SELECT id,${date},${columns} FROM ${table}`).all()
    for (const row of rows) {
      const values = fields.map(field => String(row[field] ?? ''))
      const itemId = String(row.id)
      const sortTime = Number(row[date])
      for (const term of extractShortTerms(values)) {
        insertShort.run(term, sortTime, itemId)
      }
    }
  }
}

function hasSearchIndexes(db: DatabaseSync, table: Library) {
  const check = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?')
  return Boolean(check.get(table + '_search') && check.get(table + '_short_terms'))
}

function ensureIndex(db: DatabaseSync, table: Library) {
  const pending = indexes.get(db)
  if (pending) return pending
  if (hasSearchIndexes(db, table)) {
    const ready = Promise.resolve()
    indexes.set(db, ready)
    return ready
  }
  const path = db.location()
  if (!path) throw new Error('Browser storage path is unavailable')
  const build = Promise.resolve(
    writeBrowserStore(db, () => runBrowserStorageTask({ kind: 'index', table, path }))
  ).catch(error => {
    indexes.delete(db)
    throw error
  })
  indexes.set(db, build)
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
  const time = before?.time ?? Number.MAX_SAFE_INTEGER
  const id = before?.id ?? ''
  if (!query) {
    return db
      .prepare(
        `SELECT ${columns} FROM ${table} WHERE ${date}<=? AND (${date}<? OR id>?)
        ORDER BY ${date} DESC,id LIMIT ?`
      )
      .all(time, time, id, limit) as unknown as T[]
  }
  await ensureIndex(db, table)
  if ([...query].length < 3) {
    const shortTable = table + '_short_terms'
    const qualified = columns
      .split(',')
      .map(col => `t.${col.trim()}`)
      .join(',')
    return db
      .prepare(
        `SELECT ${qualified} FROM ${shortTable} s JOIN ${table} t ON t.id=s.item_id
        WHERE s.term=? AND s.sort_time<=? AND (s.sort_time<? OR s.item_id>?)
        ORDER BY s.sort_time DESC,s.item_id ASC LIMIT ?`
      )
      .all(query, time, time, id, limit) as unknown as T[]
  }
  const index = table + '_search'
  const match = '"' + query.replaceAll('"', '""') + '"'
  return db
    .prepare(
      `SELECT ${columns} FROM ${table} WHERE ${date}<=? AND (${date}<? OR id>?)
      AND rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)
      ORDER BY ${date} DESC,id LIMIT ?`
    )
    .all(time, time, id, match, limit) as unknown as T[]
}

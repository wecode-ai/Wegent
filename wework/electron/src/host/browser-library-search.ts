import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { runBrowserStorageTask, writeBrowserStore } from './browser-storage-task.js'

type Library = 'bookmarks' | 'downloads'
type Cursor = { time: number; id: string }
const indexes = new WeakMap<DatabaseSync, Promise<void>>()

function ensureIndex(db: DatabaseSync, table: Library) {
  const pending = indexes.get(db)
  if (pending) return pending
  if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table + '_search')) {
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

/** Return only one keyset page. Short strings have no trigram, so scan
 * bounded index windows and give navigation and input a chance between them. */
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
  const indexed = query && [...query].length >= 3
  if (indexed) await ensureIndex(db, table)
  const index = table + '_search'
  const condition = indexed
    ? ` AND rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)`
    : ''
  const params = indexed ? ['"' + query.replaceAll('"', '""') + '"'] : []
  const read =
    db.prepare(`SELECT ${columns} FROM ${table} WHERE ${date}<=? AND (${date}<? OR id>?)${condition}
    ORDER BY ${date} DESC,id LIMIT ?`)
  const short = query && !indexed
  const blockSize = short ? Math.max(128, limit) : limit
  const results: T[] = []
  let time = before?.time ?? Number.MAX_SAFE_INTEGER
  let id = before?.id ?? ''
  while (results.length < limit) {
    const rows = read.all(time, time, id, ...params, blockSize)
    if (!short) return rows as unknown as T[]
    for (const row of rows) {
      const fields = table === 'bookmarks' ? [row.url, row.title, row.folder] : [row.fileName]
      if (fields.some(value => String(value).toLocaleLowerCase().includes(query)))
        results.push(row as unknown as T)
      if (results.length === limit) return results
    }
    if (rows.length < blockSize) break
    const last = rows[rows.length - 1]
    time = Number(last[date])
    id = String(last.id)
    await setImmediate()
  }
  return results
}

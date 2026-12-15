import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import {
  isHistoryRecordableUrl,
  normalizedTitle,
  persistHistory,
  type BrowserHistoryEntry,
} from './browser-history-store.js'
import type { BrowserImportItem } from '../shared/browser-profile.js'
import type { StorageTask } from './browser-storage-task.js'

function permitted(item: BrowserImportItem) {
  return /^https?:\/\//i.test(item.url) && isHistoryRecordableUrl(item.url)
}
function importBookmarks({ path, rows }: Extract<StorageTask, { kind: 'bookmarks' }>) {
  const db = new DatabaseSync(path, { timeout: 5000 })
  try {
    const insert = db.prepare(
      'INSERT INTO bookmarks(id,url,title,folder,updated) VALUES(?,?,?,?,?) ON CONFLICT(url) DO NOTHING'
    )
    let count = 0
    db.exec('BEGIN IMMEDIATE')
    for (const item of rows) {
      if (!permitted(item)) continue
      const url = new URL(item.url)
      const title = normalizedTitle(item.title ?? null) ?? url.hostname
      const folder = normalizedTitle(item.folder ?? null) ?? ''
      count += Number(insert.run(randomUUID(), url.href, title, folder, Date.now()).changes)
    }
    db.exec('COMMIT')
    return count
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}

async function importHistory({
  path,
  current,
  rows,
  capacity,
}: Extract<StorageTask, { kind: 'history' }>) {
  const seen = new Set(current.map(entry => entry.visitTimeMs + ' ' + entry.url))
  const fresh: BrowserHistoryEntry[] = []
  const now = Date.now()
  for (const item of rows) {
    const { url, visitTimeMs: time } = item
    if (
      typeof time !== 'number' ||
      !Number.isSafeInteger(time) ||
      time <= 0 ||
      time > now ||
      !permitted(item)
    )
      continue
    const key = time + ' ' + url
    if (seen.has(key)) continue
    seen.add(key)
    fresh.push({
      id: randomUUID(),
      url,
      visitTimeMs: time,
      title: normalizedTitle(item.title ?? null),
      actor: 'unknown',
    })
  }
  if (!fresh.length) return []
  // Prefer recent visits within the available space and preserve all existing entries.
  const recent = fresh.sort((a, b) => b.visitTimeMs - a.visitTimeMs).slice(0, capacity)
  const next = current.concat(recent).sort((a, b) => a.visitTimeMs - b.visitTimeMs)
  await persistHistory(path, next)
  return next
}

// The index only stores searchable trigrams. Keep the original tables as the
// source of truth and create the index on the first search, off the UI thread.
function createIndex({ path, table }: Extract<StorageTask, { kind: 'index' }>) {
  const fields = table === 'bookmarks' ? ['title', 'url', 'folder'] : ['fileName']
  const index = table + '_search'
  const columns = fields.join(',')
  const old = fields.map(field => 'old.' + field).join(',')
  const fresh = fields.map(field => 'new.' + field).join(',')
  const db = new DatabaseSync(path, { timeout: 5000 })
  try {
    db.exec('BEGIN IMMEDIATE')
    if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(index)) return
    const insert = `INSERT INTO ${index}(rowid,${columns}) VALUES(new.rowid,${fresh});`
    const remove = `INSERT INTO ${index}(${index},rowid,${columns}) VALUES('delete',old.rowid,${old});`
    db.exec(`CREATE VIRTUAL TABLE ${index} USING fts5(${columns},content='${table}',tokenize='trigram');
      CREATE TRIGGER ${index}_insert AFTER INSERT ON ${table} BEGIN ${insert} END;
      CREATE TRIGGER ${index}_delete AFTER DELETE ON ${table} BEGIN ${remove} END;
      CREATE TRIGGER ${index}_update AFTER UPDATE OF ${columns} ON ${table} BEGIN ${remove} ${insert} END;
      INSERT INTO ${index}(${index}) VALUES('rebuild'); COMMIT;`)
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}

const batch = workerData as StorageTask
parentPort?.postMessage(
  batch.kind === 'index'
    ? createIndex(batch)
    : batch.kind === 'bookmarks'
      ? importBookmarks(batch)
      : await importHistory(batch)
)

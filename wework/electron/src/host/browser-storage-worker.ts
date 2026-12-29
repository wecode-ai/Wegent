import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import {
  isHistoryRecordableUrl,
  normalizedTitle,
  persistHistory,
  type BrowserHistoryEntry,
} from './browser-history-store.js'
import {
  bookmarkShortTermFields,
  buildLibrarySearchIndexes,
  extractShortTerms,
  insertLibraryShortTerms,
  LIBRARY_SHORT_GRAMS_SUFFIX,
} from './browser-library-search.js'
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
    const shortTable = 'bookmarks' + LIBRARY_SHORT_GRAMS_SUFFIX
    const hasShortGrams = Boolean(
      db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(shortTable)
    )
    let nextUpdated = Date.now()
    for (const item of rows) {
      if (!permitted(item)) continue
      const url = new URL(item.url)
      const title = normalizedTitle(item.title ?? null) ?? url.hostname
      const folder = normalizedTitle(item.folder ?? null) ?? ''
      const id = randomUUID()
      const updated = nextUpdated--
      const result = insert.run(id, url.href, title, folder, updated)
      const changes = Number(result.changes)
      count += changes
      if (changes && hasShortGrams) {
        const rowid = Number(result.lastInsertRowid)
        insertLibraryShortTerms(
          db,
          'bookmarks',
          rowid,
          extractShortTerms(bookmarkShortTermFields(title, url.href, folder))
        )
      }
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

// The indexes only store searchable grams. Keep the original tables as the
// source of truth and create both trigram FTS5 and short-term B-tree indexes on first search, off the UI thread.
function createIndex({ path, table }: Extract<StorageTask, { kind: 'index' }>) {
  const db = new DatabaseSync(path, { timeout: 5000 })
  try {
    db.exec('BEGIN IMMEDIATE')
    buildLibrarySearchIndexes(db, table)
    db.exec('COMMIT')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}

function clearDownloads({ path, since }: Extract<StorageTask, { kind: 'clearDownloads' }>) {
  const db = new DatabaseSync(path)
  try {
    // SQLite deletes the matching search entries in the same statement via triggers.
    return Number(db.prepare('DELETE FROM downloads WHERE startedAtMs>=?').run(since).changes)
  } finally {
    db.close()
  }
}

function run(batch: StorageTask) {
  switch (batch.kind) {
    case 'index':
      return createIndex(batch)
    case 'clearDownloads':
      return clearDownloads(batch)
    case 'bookmarks':
      return importBookmarks(batch)
    case 'history':
      return importHistory(batch)
  }
}

parentPort?.postMessage(await run(workerData as StorageTask))

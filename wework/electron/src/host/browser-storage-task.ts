import { Worker } from 'node:worker_threads'
import type { DatabaseSync } from 'node:sqlite'
import type { BrowserImportItem } from '../shared/browser-profile.js'
import type { BrowserHistoryEntry } from './browser-history-store.js'

// One main-process connection owns each browser store. Workers hold a separate
// SQLite write lock. Queue conflicting writes without sleeping on the UI thread.
const pending = new WeakMap<DatabaseSync, Promise<void>>()

export function pendingBrowserWrites(db?: DatabaseSync) {
  return db && pending.get(db)
}

export function writeBrowserStore<T>(
  db: DatabaseSync | undefined,
  write: () => T | Promise<T>
): T | Promise<T> {
  const previous = pendingBrowserWrites(db)
  const result = previous ? previous.then(write) : write()
  if (db && result instanceof Promise) {
    const release = () => {
      if (pending.get(db) === done) pending.delete(db)
    }
    const done = result.then(release, release)
    pending.set(db, done)
  }
  return result
}

export type StorageTask =
  | { kind: 'index'; path: string; table: 'bookmarks' | 'downloads' }
  | { kind: 'clearDownloads'; path: string; since: number }
  | { kind: 'bookmarks'; path: string; rows: BrowserImportItem[] }
  | {
      kind: 'history'
      path: string
      rows: BrowserImportItem[]
      current: BrowserHistoryEntry[]
      capacity: number
    }

export function runBrowserStorageTask(batch: Extract<StorageTask, { kind: 'index' }>): Promise<void>
export function runBrowserStorageTask(
  batch: Extract<StorageTask, { kind: 'bookmarks' | 'clearDownloads' }>
): Promise<number>
export function runBrowserStorageTask(
  batch: Extract<StorageTask, { kind: 'history' }>
): Promise<BrowserHistoryEntry[]>
export function runBrowserStorageTask(
  batch: StorageTask
): Promise<void | number | BrowserHistoryEntry[]> {
  // Create a worker only for bulk storage operations, never at startup or while idle.
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./browser-storage-worker.js', import.meta.url), {
      workerData: batch,
    })
    function onExit() {
      reject(new Error('Browser storage task ended before reporting a result.'))
    }
    worker.once('exit', onExit)
    worker.once('message', result => {
      worker.off('exit', onExit)
      resolve(result)
    })
    worker.once('error', reject)
  })
}

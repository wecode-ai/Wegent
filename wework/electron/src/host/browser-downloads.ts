import {
  writeBrowserStore,
  pendingBrowserWrites,
  runBrowserStorageTask,
} from './browser-storage-task.js'
import type { downloadAttribution } from './browser-download-attribution.js'
import {
  clearLibrarySearchIndexes,
  libraryRows,
  syncLibraryShortTerms,
} from './browser-library-search.js'
import { shell, type DownloadItem } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  BROWSER_DOWNLOAD_SNAPSHOT_SIZE,
  browserDownloadSnapshot,
  type BrowserDownloadChange,
  type BrowserDownloadList,
  type BrowserDownloadRecord,
} from '../shared/browser-download.js'

const FILE_CHECK_BATCH_SIZE = 8
const DOWNLOAD_HISTORY_FILE = 'browser-download-history.sqlite'
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26
const columns =
  'id, label, nativeLabel, fileName, path, status, receivedBytes, totalBytes, startedAtMs, updatedAtMs'
const insertSql = `INSERT INTO downloads (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

function insertDownload(statement: StatementSync, record: BrowserDownloadRecord): number {
  const result = statement.run(
    record.id,
    record.label,
    record.nativeLabel,
    record.fileName,
    record.path,
    record.status,
    record.receivedBytes,
    record.totalBytes,
    record.startedAtMs,
    record.updatedAtMs
  )
  return Number(result.lastInsertRowid)
}

function cancelUnfinishedDownload(item: DownloadItem): void {
  const state = item.getState()
  if (state === 'progressing' || state === 'interrupted') item.cancel()
}

function isCorruptDatabase(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') {
    return false
  }
  const code = error.errcode & 0xff // The low byte is the primary SQLite result code.
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB
}

export type DownloadResult = { record: BrowserDownloadRecord; cancelled: boolean } | 'blocked'
export type DownloadCheck = (item: DownloadItem, inPageUrl?: string) => boolean
interface PendingDownload {
  id: string
  expectedUrl?: string
  inPageUrl?: string
  accepts?: DownloadCheck
  block: () => void
  start: (id: string) => void
}

/** The browser profile owns history. Only the live owner receives activity and completion hints. */
export class BrowserDownloads {
  private db: DatabaseSync | undefined
  private revision = 0
  private readonly saving = new Set<BrowserDownloadRecord>()
  private historyReadFailed = false
  private historyUnavailable = false
  private readonly exportFragment = '#wework-export-' + randomUUID() + '-'
  private readonly pending = new Map<string, PendingDownload>()
  private readonly tracked = new Map<
    string,
    (record: BrowserDownloadRecord, cancelled: boolean) => void
  >()
  private readonly counts = new Map<string, number>()
  private readonly active = new Map<string, { item: DownloadItem; record: BrowserDownloadRecord }>()
  private readonly unsaved = new Map<string, BrowserDownloadRecord>()

  constructor(
    private readonly directory: string,
    private readonly publish: (event: BrowserDownloadChange) => void
  ) {}

  private database(): DatabaseSync {
    if (this.db) return this.db
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    // Keep default rollback journal and non-blocking busy timeout so synchronous download events fail fast into
    // `unsaved` instead of stalling the Electron main thread; worker writes serialize via writeBrowserStore.
    const db = new DatabaseSync(join(this.directory, DOWNLOAD_HISTORY_FILE))
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, nativeLabel TEXT NOT NULL, fileName TEXT NOT NULL,
        path TEXT, status TEXT NOT NULL, receivedBytes INTEGER NOT NULL, totalBytes INTEGER NOT NULL,
        startedAtMs INTEGER NOT NULL, updatedAtMs INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS downloads_by_start ON downloads(startedAtMs DESC, id ASC);
        CREATE INDEX IF NOT EXISTS downloads_by_start_desc ON downloads(startedAtMs DESC, id DESC);`)
      this.db = db
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  // Chromium preserves the initial fragment in getURLChain(), including on redirects,
  // but does not send it over HTTP. An expired request cannot consume a retry or a
  // manual download of the same URL. No completed or expired IDs need to be retained.
  exportUrl(source: string) {
    return source.split('#', 1)[0] + this.exportFragment + randomUUID()
  }

  watchId(nativeLabel: string) {
    return this.pending.get(nativeLabel)?.id
  }

  noteInPageNavigation(nativeLabel: string, url: string) {
    const pending = this.pending.get(nativeLabel)
    if (!pending) return
    // Exports are bound to an exact document revision. Clicks follow the same document.
    if (pending.expectedUrl) this.revokeWatch(nativeLabel)
    else pending.inPageUrl = url
  }

  // Navigation can cancel the request entirely. Settle now, even if will-download
  // never fires. A late response still carries the old watch ID.
  revokeWatch(nativeLabel: string) {
    const pending = this.pending.get(nativeLabel)
    if (!pending) return
    this.pending.delete(nativeLabel)
    pending.block()
  }

  revokeWatches() {
    for (const pending of this.pending.values()) pending.block()
    this.pending.clear()
  }

  matchWatch(
    nativeLabel: string,
    item: DownloadItem,
    request: ReturnType<typeof downloadAttribution>,
    agent: boolean
  ) {
    const pending = this.pending.get(nativeLabel)
    if (!pending) return
    const initial = item.getURLChain()[0] ?? item.getURL()
    if (pending.expectedUrl) return initial === pending.expectedUrl ? pending.id : undefined
    // Only an HTTP request started under this watch can receive its approval
    // or complete it. Chromium handles local data/blob clicks without WebRequest.
    if (request) return request.watchId === pending.id ? pending.id : undefined
    return agent && /^(?:blob|data):/i.test(initial) ? pending.id : undefined
  }

  rejectExpected(nativeLabel: string, watchId: string) {
    if (this.watchId(nativeLabel) === watchId) this.revokeWatch(nativeLabel)
  }

  // Check a guarded response before applying a path or exposing it to download history.
  acceptResponse(nativeLabel: string | undefined, item: DownloadItem, watchId?: string) {
    const pending = nativeLabel ? this.pending.get(nativeLabel) : undefined
    const initial = item.getURLChain()[0] ?? item.getURL()
    if (pending?.expectedUrl !== initial && initial.includes(this.exportFragment)) return false
    if (!nativeLabel || !pending || pending.id !== watchId) return true
    try {
      if (!pending.accepts || pending.accepts(item, pending.inPageUrl)) return true
    } catch {
      // The tab or permission store may no longer be available.
    }
    this.rejectExpected(nativeLabel, watchId)
    return false
  }

  watchNext(nativeLabel: string, expectedUrl?: string, accepts?: DownloadCheck) {
    if (this.pending.has(nativeLabel))
      throw new Error('A download trigger is already pending in this tab.')
    let downloadId: string | undefined
    let resolve!: (value: DownloadResult) => void
    const result = new Promise<DownloadResult>(complete => {
      resolve = complete
    })
    const pending: PendingDownload = {
      id: randomUUID(),
      expectedUrl,
      accepts,
      block: () => resolve('blocked'),
      start: id => {
        downloadId = id
        this.tracked.set(id, (record, cancelled) => resolve({ record: { ...record }, cancelled }))
      },
    }
    this.pending.set(nativeLabel, pending)
    return {
      result,
      release: () => {
        if (!downloadId) {
          if (this.pending.get(nativeLabel) === pending) this.pending.delete(nativeLabel)
          return
        }
        if (!this.tracked.delete(downloadId) || !expectedUrl) return
        const active = this.active.get(downloadId)
        if (active) cancelUnfinishedDownload(active.item)
      },
    }
  }

  isActive(nativeLabel: string) {
    return this.counts.has(nativeLabel)
  }

  private untrack(record: BrowserDownloadRecord) {
    this.active.delete(record.id)
    const count = (this.counts.get(record.nativeLabel) ?? 1) - 1
    if (count) this.counts.set(record.nativeLabel, count)
    else this.counts.delete(record.nativeLabel)
  }

  track(owner: { label: string; nativeLabel: string }, item: DownloadItem, watchId?: string): void {
    const id = randomUUID()
    const startedAtMs = Date.now()
    const record: BrowserDownloadRecord = {
      id,
      label: owner.label,
      nativeLabel: owner.nativeLabel,
      fileName: item.getFilename(),
      path: null,
      status: 'started',
      receivedBytes: 0,
      totalBytes: 0,
      startedAtMs,
      updatedAtMs: startedAtMs,
    }
    this.active.set(id, { item, record })
    this.counts.set(record.nativeLabel, (this.counts.get(record.nativeLabel) ?? 0) + 1)
    const pending = this.pending.get(record.nativeLabel)
    if (pending && pending.id === watchId) {
      pending.start(id)
      this.pending.delete(record.nativeLabel)
    }
    const update = (status: BrowserDownloadRecord['status'], done = false, cancelled = false) => {
      if (!this.active.has(id)) return
      record.status = status
      record.path = item.getSavePath() || record.path
      if (record.path) record.fileName = basename(record.path)
      record.receivedBytes = item.getReceivedBytes()
      record.totalBytes = item.getTotalBytes()
      record.updatedAtMs = Date.now()
      if (done) {
        this.untrack(record)
        this.tracked.get(id)?.(record, cancelled)
        this.tracked.delete(id)
        return this.saveFinished(record)
      }
      this.publish({ ...record, revision: ++this.revision })
    }
    update('started')
    item.on('updated', (_event, state) => {
      const paused = item.isPaused() || (state === 'interrupted' && item.canResume())
      update(paused ? 'paused' : 'progress')
    })
    item.once('done', (_event, state) =>
      update(state === 'completed' ? 'finished' : 'failed', true, state === 'cancelled')
    )
  }

  private saveFinished(record: BrowserDownloadRecord) {
    // A list waiting on an earlier write can resume before this insert runs.
    if (pendingBrowserWrites(this.db)) this.saving.add(record)
    void writeBrowserStore(this.db, () => {
      this.saving.delete(record)
      let db: DatabaseSync
      try {
        db = this.database()
        db.exec('BEGIN')
        const rowid = insertDownload(db.prepare(insertSql), record)
        syncLibraryShortTerms(db, 'downloads', rowid, record.startedAtMs, [record.fileName])
        db.exec('COMMIT')
      } catch (error) {
        if (this.db?.isTransaction) this.db.exec('ROLLBACK')
        this.unsaved.set(record.id, record)
        console.warn('[downloads] Failed to save completed download to history', error)
        this.publishHistoryStatus()
        return
      }
      this.restoreUnsaved(db)
      this.publishHistoryStatus()
    })
    this.publish({ ...record, revision: ++this.revision })
  }

  private restoreUnsaved(db: DatabaseSync): void {
    if (!this.unsaved.size) return
    try {
      const insert = db.prepare(insertSql)
      db.exec('BEGIN')
      for (const pending of this.unsaved.values()) {
        const rowid = insertDownload(insert, pending)
        syncLibraryShortTerms(db, 'downloads', rowid, pending.startedAtMs, [pending.fileName])
      }
      db.exec('COMMIT')
      this.unsaved.clear()
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      console.warn('[downloads] Failed to restore unsaved download history', error)
    }
  }

  private publishHistoryStatus(): void {
    const historyUnavailable = this.historyReadFailed || this.unsaved.size > 0
    if (historyUnavailable === this.historyUnavailable) return
    this.historyUnavailable = historyUnavailable
    this.publish({ historyUnavailable, revision: ++this.revision })
  }

  relabel(from: string, to: string): void {
    for (const { record } of this.active.values()) {
      if (record.label === from) record.label = to
    }
  }

  pause(id: string): void {
    const { item, record } = this.requiredActive(id)
    if (item.getState() === 'progressing') {
      item.pause()
      record.status = 'paused'
      this.publish({ ...record, revision: ++this.revision })
    }
  }

  resume(id: string): void {
    const { item, record } = this.requiredActive(id)
    if (!item.canResume()) throw new Error('Embedded browser download cannot resume')
    item.resume()
    record.status = 'progress'
    this.publish({ ...record, revision: ++this.revision })
  }

  private requiredActive(id: string) {
    const active = this.active.get(id)
    if (!active) throw new Error('Embedded browser download is no longer active')
    return active
  }

  async delete(id: string): Promise<void> {
    const { item, record } = this.requiredActive(id)
    this.untrack(record)
    this.tracked.get(id)?.(record, true)
    this.tracked.delete(id)
    try {
      cancelUnfinishedDownload(item)
      if (record.path) await rm(record.path, { force: true })
    } catch (error) {
      record.status = 'failed'
      this.saveFinished(record)
      throw error
    }
    this.publish({ ...record, status: 'deleted', revision: ++this.revision })
  }

  removeRecord(id: string) {
    return writeBrowserStore(this.db, () => {
      const record =
        this.unsaved.get(id) ??
        this.database().prepare('DELETE FROM downloads WHERE id = ? RETURNING *').get(id)
      if (!record) return
      this.unsaved.delete(id)
      this.publishHistoryStatus()
      this.publish({
        ...(record as unknown as BrowserDownloadRecord),
        status: 'deleted',
        historyRemoval: true,
        revision: ++this.revision,
      })
    })
  }

  private publishClear() {
    // The serial write queue has already flushed all completions before this clear.
    // Later completions are visible to the renderer but not yet in SQLite.
    const retained: Record<string, true> = {}
    for (const record of this.saving) retained[record.id] = true
    this.publishHistoryStatus()
    this.publish({ cleared: true, revision: ++this.revision, retained })
  }

  clearHistory(since = 0) {
    if (since > 0) {
      const db = this.database()
      return writeBrowserStore(db, async () => {
        // The start-time index can answer an empty range without launching a worker.
        const match = db.prepare('SELECT 1 FROM downloads WHERE startedAtMs>=? LIMIT 1').get(since)
        let changes = 0
        if (match) {
          const path = db.location()
          if (!path) throw new Error('Browser storage path is unavailable')
          changes = await runBrowserStorageTask({ kind: 'clearDownloads', path, since })
        }
        const pendingCount = this.unsaved.size
        for (const [id, record] of this.unsaved)
          if (record.startedAtMs >= since) this.unsaved.delete(id)
        if (!changes && this.unsaved.size === pendingCount) return
        this.publishClear()
      })
    }
    return writeBrowserStore(this.db, () => {
      try {
        const db = this.database()
        db.exec('BEGIN')
        try {
          clearLibrarySearchIndexes(db, 'downloads')
          db.prepare('DELETE FROM downloads').run()
          db.exec('COMMIT')
        } catch (inner) {
          if (db.isTransaction) db.exec('ROLLBACK')
          throw inner
        }
      } catch (error) {
        if (!isCorruptDatabase(error)) throw error
        this.db?.close()
        this.db = undefined
        // Clear owns this history file and its journals. A future access creates a fresh database.
        for (const suffix of ['-journal', '-wal', '-shm', '']) {
          rmSync(join(this.directory, DOWNLOAD_HISTORY_FILE + suffix), { force: true })
        }
      }
      this.unsaved.clear()
      this.historyReadFailed = false
      this.publishClear()
    })
  }

  async search(text: string, before?: { time: number; id: string; rowid?: number }, limit = 50) {
    const writing = pendingBrowserWrites(this.db)
    if (writing) await writing
    const size = Math.min(100, Math.max(1, limit))
    const rows = await libraryRows<BrowserDownloadRecord & { rowid: number }>(
      this.database(),
      'downloads',
      `rowid, ${columns}`,
      text,
      size + 1,
      before
    )
    const more = rows.length > size
    const pageRows = rows.slice(0, size)
    const last = pageRows.at(-1)
    const entries: BrowserDownloadRecord[] = pageRows.map(row => {
      const record = { ...row } as Partial<BrowserDownloadRecord & { rowid: number }>
      delete record.rowid
      return record as BrowserDownloadRecord
    })
    for (let offset = 0; offset < entries.length; offset += FILE_CHECK_BATCH_SIZE) {
      await Promise.all(
        entries.slice(offset, offset + FILE_CHECK_BATCH_SIZE).map(async entry => {
          if (entry.status === 'finished') entry.fileExists = await isFile(entry.path)
        })
      )
    }
    return {
      entries,
      next:
        more && last ? { time: last.startedAtMs, id: last.id, rowid: Number(last.rowid) } : null,
    }
  }

  async list(): Promise<BrowserDownloadList> {
    const writing = pendingBrowserWrites(this.db)
    if (writing) await writing
    // Later events must still be applied while restoring unsaved rows or checking files.
    const revision = this.revision
    const records = [
      ...Array.from(this.active.values(), ({ record }) => ({ ...record })),
      ...this.saving,
      ...Array.from(this.unsaved.values(), record => ({ ...record })),
    ]
    try {
      const db = this.database()
      const stored = db
        .prepare(`SELECT ${columns} FROM downloads ORDER BY startedAtMs DESC, id ASC LIMIT ?`)
        .all(Math.max(0, BROWSER_DOWNLOAD_SNAPSHOT_SIZE - this.active.size))
      records.push(...(stored as unknown as BrowserDownloadRecord[]))
      // This snapshot already contains pending rows. Flush after reading to include each ID once.
      if (this.unsaved.size) {
        const restore = writeBrowserStore(db, () => this.restoreUnsaved(db))
        if (restore) await restore
      }
      this.historyReadFailed = false
    } catch (error) {
      this.historyReadFailed = true
      if (!records.length) throw error
      console.warn('[downloads] Failed to read download history', error)
    } finally {
      this.publishHistoryStatus()
    }
    const { historyUnavailable, historyReadFailed } = this
    const downloads = browserDownloadSnapshot(records)
    for (let offset = 0; offset < downloads.length; offset += FILE_CHECK_BATCH_SIZE) {
      const batch = downloads.slice(offset, offset + FILE_CHECK_BATCH_SIZE)
      await Promise.all(
        batch.map(async record => {
          if (record.status === 'finished') record.fileExists = await isFile(record.path)
        })
      )
    }
    return { revision, downloads, historyUnavailable, historyReadFailed }
  }

  async openFile(id: string, reveal: boolean): Promise<void> {
    const writing = pendingBrowserWrites(this.db)
    if (writing) await writing
    const record =
      this.unsaved.get(id) ??
      this.database().prepare('SELECT status, path FROM downloads WHERE id = ?').get(id)
    const path = record?.path
    if (record?.status !== 'finished' || typeof path !== 'string' || !(await isFile(path)))
      throw new Error('Downloaded file is unavailable')
    if (reveal) shell.showItemInFolder(path)
    else {
      const error = await shell.openPath(path)
      if (error) throw new Error(error)
    }
  }

  stop() {
    const activeDownloads = [...this.active.values()]
    this.active.clear()
    this.counts.clear()
    this.revokeWatches()
    this.tracked.clear()
    for (const { item } of activeDownloads) cancelUnfinishedDownload(item)
    return writeBrowserStore(this.db, () => {
      this.unsaved.clear()
      this.db?.close()
      this.db = undefined
    })
  }
}

async function isFile(path: string | null): Promise<boolean | undefined> {
  if (!path) return false
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : undefined
  }
}

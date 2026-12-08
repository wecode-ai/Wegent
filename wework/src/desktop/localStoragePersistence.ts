import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isElectronRuntime } from '@/lib/runtime-environment'

const RETIRED_OPENAI_CATALOG_KEY = 'wework.plugins.openAiCatalog.v1'

interface PendingStorageUpdate {
  clear: boolean
  changes: Map<string, string | null>
}

type QueuedStorageOperation =
  | {
      kind: 'batch'
      update: PendingStorageUpdate
    }
  | {
      kind: 'commit'
      key: string
      value: string
      resolve: () => void
      reject: (error: unknown) => void
    }

interface StorageMethods {
  setItem: Storage['setItem']
  removeItem: Storage['removeItem']
  clear: Storage['clear']
}

const STORAGE_METHODS = Symbol.for('wework.desktop.localStoragePersistence.methods')

let installed = false
const queuedOperations: QueuedStorageOperation[] = []
let activeCommitKey: string | null = null
let flushScheduled = false
let drainActive = false
let writeQueue: Promise<void> = Promise.resolve()
let writeFailure: unknown = null
let retryUpdate: PendingStorageUpdate | null = null

export async function initializeDesktopLocalStoragePersistence(): Promise<void> {
  if (!isElectronRuntime() || installed) return

  const localStorage = window.localStorage
  restoreStorageMethods(localStorage)
  const durableEntries = await invokeDesktopHost<Record<string, string>>(
    'rendererStorage.initialize',
    {
      entries: storageEntries(localStorage),
    }
  )
  const { [RETIRED_OPENAI_CATALOG_KEY]: retiredCatalog, ...browserEntries } = durableEntries
  replaceStorage(localStorage, browserEntries)
  // Discard the rebuildable catalog from builds that stored it in the shared file.
  if (retiredCatalog !== undefined) queueChange(RETIRED_OPENAI_CATALOG_KEY, null)
  installPersistence(localStorage)
  installed = true
}

export async function flushDesktopLocalStoragePersistence(): Promise<void> {
  if (flushScheduled) flushPendingChanges()
  else if (hasPendingUpdate() || retryUpdate !== null || writeFailure !== null) startDrain()
  await writeQueue
  if (writeFailure !== null) throw writeFailure
}

/** Durable commands read the host snapshot, not another window's pending browser cache. */
export async function readCommittedLocalStorageValue(key: string): Promise<string | null> {
  if (!isElectronRuntime()) return localStorage.getItem(key)
  if (flushScheduled || hasPendingUpdate() || retryUpdate !== null) flushPendingChanges()
  await writeQueue
  const entries = await invokeDesktopHost<Record<string, string>>('rendererStorage.initialize', {
    entries: {},
  })
  return Object.hasOwn(entries, key) ? entries[key] : null
}

/** Publish the value only after the owning host has committed it. */
export async function commitLocalStorageValue(key: string, value: string): Promise<void> {
  if (!isElectronRuntime()) {
    localStorage.setItem(key, value)
    return
  }
  const commit = new Promise<void>((resolve, reject) => {
    queuedOperations.push({
      kind: 'commit',
      key,
      value,
      resolve,
      reject,
    })
  })
  flushScheduled = false
  startDrain()
  await commit
}

export async function readRetirements(scope: string): Promise<Record<string, string>> {
  if (isElectronRuntime()) return invokeDesktopHost('rendererStorage.readRetirements', { scope })
  return Object.fromEntries(
    Object.keys(localStorage)
      .filter(key => key.startsWith(scope))
      .map(key => [key, localStorage.getItem(key)!])
  )
}

export async function acknowledgeRetirement(key: string, expected: string) {
  const storage = window.localStorage
  if (
    isElectronRuntime() &&
    !(await invokeDesktopHost<boolean>('rendererStorage.acknowledgeRetirement', { key, expected }))
  )
    return
  if (storage.getItem(key) !== expected) return
  const prototype = storagePrototype(storage)
  ;(prototype[STORAGE_METHODS] ?? prototype).removeItem.call(storage, key)
}

function storageEntries(storage: Storage): Record<string, string> {
  const entries: Array<[string, string]> = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key === null) continue
    const value = storage.getItem(key)
    if (value !== null) entries.push([key, value])
  }
  return Object.fromEntries(entries)
}

function replaceStorage(storage: Storage, entries: Record<string, string>): void {
  storage.clear()
  for (const [key, value] of Object.entries(entries)) {
    storage.setItem(key, value)
  }
}

function installPersistence(localStorage: Storage): void {
  const prototype = storagePrototype(localStorage)
  const methods = prototype[STORAGE_METHODS] ?? {
    setItem: prototype.setItem,
    removeItem: prototype.removeItem,
    clear: prototype.clear,
  }
  Object.defineProperty(prototype, STORAGE_METHODS, {
    configurable: true,
    value: methods,
  })

  prototype.setItem = function setItem(key: string, value: string): void {
    const normalizedKey = String(key)
    const normalizedValue = String(value)
    const previous = this === localStorage ? this.getItem(normalizedKey) : null
    methods.setItem.call(this, key, value)
    if (
      this === localStorage &&
      (previous !== normalizedValue ||
        writeFailure !== null ||
        hasPendingCommitForKey(normalizedKey))
    )
      queueChange(normalizedKey, normalizedValue)
  }
  prototype.removeItem = function removeItem(key: string): void {
    methods.removeItem.call(this, key)
    if (this === localStorage) queueChange(String(key), null)
  }
  prototype.clear = function clear(): void {
    methods.clear.call(this)
    if (this === localStorage) queueClear()
  }
}

function restoreStorageMethods(localStorage: Storage): void {
  const prototype = storagePrototype(localStorage)
  const methods = prototype[STORAGE_METHODS]
  if (!methods) return
  prototype.setItem = methods.setItem
  prototype.removeItem = methods.removeItem
  prototype.clear = methods.clear
}

function storagePrototype(storage: Storage): Storage & {
  [key: symbol]: StorageMethods | undefined
} {
  return Object.getPrototypeOf(storage) as Storage & {
    [key: symbol]: StorageMethods | undefined
  }
}

function queueChange(key: string, value: string | null): void {
  const tail = queuedOperations.at(-1)
  if (tail?.kind === 'batch') {
    tail.update.changes.set(key, value)
  } else {
    queuedOperations.push({
      kind: 'batch',
      update: {
        clear: false,
        changes: new Map([[key, value]]),
      },
    })
  }
  scheduleFlush()
}

function queueClear(): void {
  const tail = queuedOperations.at(-1)
  if (tail?.kind === 'batch') {
    tail.update = {
      clear: true,
      changes: new Map(),
    }
  } else {
    queuedOperations.push({
      kind: 'batch',
      update: {
        clear: true,
        changes: new Map(),
      },
    })
  }
  scheduleFlush()
}

function scheduleFlush(): void {
  if (flushScheduled) return
  flushScheduled = true
  queueMicrotask(flushPendingChanges)
}

function hasPendingUpdate(): boolean {
  return queuedOperations.length > 0
}

function flushPendingChanges(): void {
  flushScheduled = false
  if (!hasPendingUpdate() && retryUpdate === null) return
  startDrain()
}

function isCommitSupersededInBrowser(key: string): boolean {
  return queuedOperations.some(
    operation =>
      operation.kind === 'batch' && (operation.update.clear || operation.update.changes.has(key))
  )
}

function hasQueuedCommit(): boolean {
  return queuedOperations.some(operation => operation.kind === 'commit')
}

function hasPendingCommitForKey(key: string): boolean {
  return (
    activeCommitKey === key ||
    queuedOperations.some(operation => operation.kind === 'commit' && operation.key === key)
  )
}

function foldLeadingBatchesIntoRetry(): void {
  while (queuedOperations[0]?.kind === 'batch') {
    const nextBatch = queuedOperations.shift()
    if (nextBatch?.kind !== 'batch') break
    retryUpdate = retryUpdate ? mergeUpdates(retryUpdate, nextBatch.update) : nextBatch.update
  }
}

function startDrain(): void {
  if (drainActive) return
  drainActive = true
  writeQueue = writeQueue.then(async () => {
    try {
      while (queuedOperations.length > 0 || retryUpdate !== null) {
        const nextOperation = queuedOperations.shift()
        if (!nextOperation) {
          const persistedUpdate = retryUpdate
          if (!persistedUpdate) break
          retryUpdate = null
          try {
            await invokeDesktopHost('rendererStorage.update', {
              clear: persistedUpdate.clear,
              changes: Object.fromEntries(persistedUpdate.changes),
            })
            writeFailure = null
          } catch (error) {
            retryUpdate = persistedUpdate
            writeFailure = error
            console.error('[Wework] Failed to persist renderer localStorage:', error)
            if (!hasQueuedCommit()) break
            foldLeadingBatchesIntoRetry()
          }
          continue
        }

        if (nextOperation.kind === 'batch') {
          const persistedUpdate = retryUpdate
            ? mergeUpdates(retryUpdate, nextOperation.update)
            : nextOperation.update
          retryUpdate = null
          try {
            await invokeDesktopHost('rendererStorage.update', {
              clear: persistedUpdate.clear,
              changes: Object.fromEntries(persistedUpdate.changes),
            })
            writeFailure = null
          } catch (error) {
            retryUpdate = persistedUpdate
            writeFailure = error
            console.error('[Wework] Failed to persist renderer localStorage:', error)
            if (!hasQueuedCommit()) break
            foldLeadingBatchesIntoRetry()
          }
          continue
        }

        const commitUpdate: PendingStorageUpdate = {
          clear: false,
          changes: new Map([[nextOperation.key, nextOperation.value]]),
        }
        const persisted = retryUpdate ? mergeUpdates(retryUpdate, commitUpdate) : commitUpdate
        activeCommitKey = nextOperation.key
        try {
          await invokeDesktopHost('rendererStorage.update', {
            clear: persisted.clear,
            changes: Object.fromEntries(persisted.changes),
          })
          retryUpdate = null
          writeFailure = null
          if (!isCommitSupersededInBrowser(nextOperation.key)) {
            try {
              const storage = window.localStorage
              const prototype = storagePrototype(storage)
              const methods = prototype[STORAGE_METHODS] ?? prototype
              methods.setItem.call(storage, nextOperation.key, nextOperation.value)
            } catch (error) {
              console.error('[Wework] Could not publish committed localStorage value:', error)
            }
          }
          nextOperation.resolve()
        } catch (error) {
          // A rejected command is not a queued write to retry alongside unrelated changes.
          nextOperation.reject(error)
          if (retryUpdate !== null) {
            if (!hasQueuedCommit()) break
            foldLeadingBatchesIntoRetry()
          }
        } finally {
          activeCommitKey = null
        }
      }
    } finally {
      drainActive = false
    }
  })
}

function mergeUpdates(
  previous: PendingStorageUpdate,
  next: PendingStorageUpdate
): PendingStorageUpdate {
  if (next.clear) return next
  const changes = new Map(previous.changes)
  for (const [key, value] of next.changes) changes.set(key, value)
  return {
    clear: previous.clear,
    changes,
  }
}

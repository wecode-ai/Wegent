import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isElectronRuntime } from '@/lib/runtime-environment'

const RETIRED_OPENAI_CATALOG_KEY = 'wework.plugins.openAiCatalog.v1'

interface PendingStorageUpdate {
  clear: boolean
  changes: Map<string, string | null>
}

interface BatchOperationNode {
  kind: 'batch'
  maxSeq: number
  update: PendingStorageUpdate
  next: QueuedStorageOperation | null
}

interface CommitOperationNode {
  kind: 'commit'
  seq: number
  key: string
  value: string
  resolve: () => void
  reject: (error: unknown) => void
  next: QueuedStorageOperation | null
}

type QueuedStorageOperation = BatchOperationNode | CommitOperationNode

interface WriteBarrier {
  targetSeq: number
  rejectOnFailure: boolean
  resolve: () => void
  reject: (error: unknown) => void
  next: WriteBarrier | null
}

interface StorageMethods {
  setItem: Storage['setItem']
  removeItem: Storage['removeItem']
  clear: Storage['clear']
}

const STORAGE_METHODS = Symbol.for('wework.desktop.localStoragePersistence.methods')

let installed = false
let queueHead: QueuedStorageOperation | null = null
let queueTail: QueuedStorageOperation | null = null
let queuedCommitCount = 0
const pendingCommitsByKey = new Map<string, number>()
let queuedBatchClearCount = 0
const queuedBatchCountByKey = new Map<string, number>()

let barrierHead: WriteBarrier | null = null
let barrierTail: WriteBarrier | null = null

let nextWriteSeq = 0
let settledWriteSeq = 0
let flushScheduled = false
let drainActive = false
let writeFailure: unknown = null
let retryUpdate: PendingStorageUpdate | null = null
let retryMaxSeq = 0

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
  const targetSeq = prepareBarrierTargetSeq()
  if (targetSeq === null) {
    if (writeFailure !== null) throw writeFailure
    return
  }
  startDrain()
  await waitForWriteBoundary(targetSeq, true)
}

/** Durable commands read the host snapshot, not another window's pending browser cache. */
export async function readCommittedLocalStorageValue(key: string): Promise<string | null> {
  if (!isElectronRuntime()) return localStorage.getItem(key)
  if (flushScheduled) flushPendingChanges()
  const targetSeq = prepareBarrierTargetSeq()
  if (targetSeq !== null) {
    startDrain()
    await waitForWriteBoundary(targetSeq, false)
  }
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
    const seq = ++nextWriteSeq
    enqueueOperation({
      kind: 'commit',
      seq,
      key,
      value,
      resolve,
      reject,
      next: null,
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

function incrementKeyCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function decrementKeyCount(map: Map<string, number>, key: string): void {
  const nextCount = (map.get(key) ?? 0) - 1
  if (nextCount > 0) map.set(key, nextCount)
  else map.delete(key)
}

function enqueueOperation(operation: QueuedStorageOperation): void {
  if (queueTail) {
    queueTail.next = operation
    queueTail = operation
  } else {
    queueHead = operation
    queueTail = operation
  }
  if (operation.kind === 'commit') {
    queuedCommitCount += 1
    incrementKeyCount(pendingCommitsByKey, operation.key)
  } else {
    if (operation.update.clear) queuedBatchClearCount += 1
    for (const key of operation.update.changes.keys()) {
      incrementKeyCount(queuedBatchCountByKey, key)
    }
  }
}

function dequeueOperation(): QueuedStorageOperation | null {
  const head = queueHead
  if (!head) return null
  queueHead = head.next
  if (!queueHead) queueTail = null
  head.next = null
  if (head.kind === 'commit') {
    queuedCommitCount -= 1
  } else {
    if (head.update.clear) queuedBatchClearCount -= 1
    for (const key of head.update.changes.keys()) {
      decrementKeyCount(queuedBatchCountByKey, key)
    }
  }
  return head
}

function queueChange(key: string, value: string | null): void {
  const seq = ++nextWriteSeq
  if (queueTail?.kind === 'batch') {
    if (!queueTail.update.changes.has(key)) {
      incrementKeyCount(queuedBatchCountByKey, key)
    }
    queueTail.update.changes.set(key, value)
    queueTail.maxSeq = seq
  } else {
    enqueueOperation({
      kind: 'batch',
      maxSeq: seq,
      update: {
        clear: false,
        changes: new Map([[key, value]]),
      },
      next: null,
    })
  }
  scheduleFlush()
}

function queueClear(): void {
  const seq = ++nextWriteSeq
  if (queueTail?.kind === 'batch') {
    for (const key of queueTail.update.changes.keys()) {
      decrementKeyCount(queuedBatchCountByKey, key)
    }
    if (!queueTail.update.clear) {
      queuedBatchClearCount += 1
    }
    queueTail.update = {
      clear: true,
      changes: new Map(),
    }
    queueTail.maxSeq = seq
  } else {
    enqueueOperation({
      kind: 'batch',
      maxSeq: seq,
      update: {
        clear: true,
        changes: new Map(),
      },
      next: null,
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
  return queueHead !== null
}

function flushPendingChanges(): void {
  flushScheduled = false
  if (!hasPendingUpdate() && retryUpdate === null) return
  startDrain()
}

function prepareBarrierTargetSeq(): number | null {
  if (retryUpdate !== null && !hasPendingUpdate() && !drainActive) {
    retryMaxSeq = ++nextWriteSeq
    return retryMaxSeq
  }
  if (!hasPendingUpdate() && retryUpdate === null && !drainActive) {
    return null
  }
  return Math.max(nextWriteSeq, retryMaxSeq)
}

function waitForWriteBoundary(targetSeq: number, rejectOnFailure: boolean): Promise<void> {
  if (settledWriteSeq >= targetSeq) {
    if (rejectOnFailure && writeFailure !== null) {
      return Promise.reject(writeFailure)
    }
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const barrier: WriteBarrier = {
      targetSeq,
      rejectOnFailure,
      resolve,
      reject,
      next: null,
    }
    if (barrierTail) {
      barrierTail.next = barrier
      barrierTail = barrier
    } else {
      barrierHead = barrier
      barrierTail = barrier
    }
  })
}

function settleBarriersUpTo(seq: number, failure: unknown): void {
  if (seq > settledWriteSeq) settledWriteSeq = seq
  while (barrierHead && barrierHead.targetSeq <= settledWriteSeq) {
    const barrier = barrierHead
    barrierHead = barrier.next
    if (!barrierHead) barrierTail = null
    barrier.next = null
    if (failure !== null && barrier.rejectOnFailure) {
      barrier.reject(failure)
    } else {
      barrier.resolve()
    }
  }
}

function isCommitSupersededInBrowser(key: string): boolean {
  return queuedBatchClearCount > 0 || (queuedBatchCountByKey.get(key) ?? 0) > 0
}

function hasQueuedCommit(): boolean {
  return queuedCommitCount > 0
}

function hasPendingCommitForKey(key: string): boolean {
  return (pendingCommitsByKey.get(key) ?? 0) > 0
}

function foldLeadingBatchesIntoRetry(): void {
  while (queueHead?.kind === 'batch') {
    const nextBatch = dequeueOperation()
    if (nextBatch?.kind !== 'batch') break
    retryUpdate = retryUpdate ? mergeUpdates(retryUpdate, nextBatch.update) : nextBatch.update
    if (nextBatch.maxSeq > retryMaxSeq) retryMaxSeq = nextBatch.maxSeq
  }
}

function startDrain(): void {
  if (drainActive) return
  drainActive = true
  void (async () => {
    try {
      while (queueHead !== null || retryUpdate !== null) {
        const nextOperation = dequeueOperation()
        if (!nextOperation) {
          const persistedUpdate = retryUpdate
          const persistedSeq = retryMaxSeq
          if (!persistedUpdate) break
          retryUpdate = null
          try {
            await invokeDesktopHost('rendererStorage.update', {
              clear: persistedUpdate.clear,
              changes: Object.fromEntries(persistedUpdate.changes),
            })
            writeFailure = null
            retryMaxSeq = 0
            settleBarriersUpTo(persistedSeq, null)
          } catch (error) {
            retryUpdate = persistedUpdate
            retryMaxSeq = persistedSeq
            writeFailure = error
            console.error('[Wework] Failed to persist renderer localStorage:', error)
            foldLeadingBatchesIntoRetry()
            settleBarriersUpTo(retryMaxSeq, error)
            if (!hasQueuedCommit()) break
          }
          continue
        }

        if (nextOperation.kind === 'batch') {
          const persistedUpdate = retryUpdate
            ? mergeUpdates(retryUpdate, nextOperation.update)
            : nextOperation.update
          const persistedSeq = Math.max(retryMaxSeq, nextOperation.maxSeq)
          retryUpdate = null
          try {
            await invokeDesktopHost('rendererStorage.update', {
              clear: persistedUpdate.clear,
              changes: Object.fromEntries(persistedUpdate.changes),
            })
            writeFailure = null
            retryMaxSeq = 0
            settleBarriersUpTo(persistedSeq, null)
          } catch (error) {
            retryUpdate = persistedUpdate
            retryMaxSeq = persistedSeq
            writeFailure = error
            console.error('[Wework] Failed to persist renderer localStorage:', error)
            foldLeadingBatchesIntoRetry()
            settleBarriersUpTo(retryMaxSeq, error)
            if (!hasQueuedCommit()) break
          }
          continue
        }

        const commitUpdate: PendingStorageUpdate = {
          clear: false,
          changes: new Map([[nextOperation.key, nextOperation.value]]),
        }
        const persisted = retryUpdate ? mergeUpdates(retryUpdate, commitUpdate) : commitUpdate
        const persistedSeq = Math.max(retryMaxSeq, nextOperation.seq)
        try {
          await invokeDesktopHost('rendererStorage.update', {
            clear: persisted.clear,
            changes: Object.fromEntries(persisted.changes),
          })
          retryUpdate = null
          retryMaxSeq = 0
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
          settleBarriersUpTo(persistedSeq, null)
        } catch (error) {
          // A rejected command is not a queued write to retry alongside unrelated changes.
          nextOperation.reject(error)
          if (retryUpdate !== null) {
            foldLeadingBatchesIntoRetry()
            settleBarriersUpTo(Math.max(persistedSeq, retryMaxSeq), writeFailure)
            if (!hasQueuedCommit()) break
          } else {
            settleBarriersUpTo(persistedSeq, null)
          }
        } finally {
          decrementKeyCount(pendingCommitsByKey, nextOperation.key)
        }
      }
    } finally {
      drainActive = false
      // If a new barrier or operation arrived right as the loop exited, re-arm drain.
      if (queueHead !== null || (retryUpdate !== null && barrierHead !== null)) {
        startDrain()
      }
    }
  })()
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

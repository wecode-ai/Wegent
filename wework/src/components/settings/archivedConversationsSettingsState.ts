export interface ArchivedBulkDeleteProgress {
  completed: number
  total: number
  running: boolean
}

type BulkDeleteProgressListener = (progress: ArchivedBulkDeleteProgress | null) => void
type BulkDeleteDeletedListener = (deletedKeys: Set<string>) => void

let archivedBulkDeleteProgress: ArchivedBulkDeleteProgress | null = null
type CleanupListener = (failedKey: string | null, firstFailure: boolean) => void
let cleanupNoticePending = true
const archivedCleanupListeners = new Set<CleanupListener>()
const archivedCleanupFailedKeys = new Map<string, string>()
const archivedBulkDeletedKeys = new Set<string>()
const archivedBulkDeleteProgressListeners = new Set<BulkDeleteProgressListener>()
const archivedBulkDeleteDeletedListeners = new Set<BulkDeleteDeletedListener>()

export function beginArchivedCleanup(keys: string[]) {
  cleanupNoticePending = true
  clearArchivedCleanupFailures(keys)
}

export function clearArchivedCleanupFailures(keys: string[]) {
  let changed = false
  for (const key of keys) {
    if (archivedCleanupFailedKeys.delete(key)) changed = true
  }
  if (changed) archivedCleanupListeners.forEach(listener => listener(null, false))
}

export function hasArchivedCleanupFailedKey(key: string) {
  return archivedCleanupFailedKeys.has(key)
}

export function getArchivedCleanupError() {
  // Keep the page alert bounded. Each visible row owns its complete diagnostic.
  const messages: string[] = []
  for (const message of archivedCleanupFailedKeys.values()) {
    if (messages.length === 3) {
      messages.push('…')
      break
    }
    messages.push(message)
  }
  return messages.join('\n') || null
}

export function getArchivedCleanupFailure(key: string) {
  return archivedCleanupFailedKeys.get(key)
}

export function reportArchivedCleanupFailure(key: string, error: string) {
  if (archivedCleanupFailedKeys.get(key) === error) return
  const firstFailure = cleanupNoticePending || !archivedCleanupFailedKeys.size
  cleanupNoticePending = false
  archivedCleanupFailedKeys.set(key, error)
  archivedBulkDeletedKeys.delete(key)
  archivedCleanupListeners.forEach(listener => listener(key, firstFailure))
}

export function subscribeArchivedCleanupError(listener: CleanupListener) {
  archivedCleanupListeners.add(listener)
  return () => {
    archivedCleanupListeners.delete(listener)
  }
}

export function getArchivedBulkDeleteProgress() {
  return archivedBulkDeleteProgress
}

export function hasArchivedBulkDeletedKey(key: string) {
  return archivedBulkDeletedKeys.has(key)
}

export function setArchivedBulkDeleteProgress(progress: ArchivedBulkDeleteProgress | null) {
  archivedBulkDeleteProgress = progress
  archivedBulkDeleteProgressListeners.forEach(listener => listener(progress))
}

export function notifyArchivedBulkDeleteDeleted(deletedKeys: Set<string>) {
  const acceptedKeys = new Set([...deletedKeys].filter(key => !archivedCleanupFailedKeys.has(key)))
  acceptedKeys.forEach(key => archivedBulkDeletedKeys.add(key))
  archivedBulkDeleteDeletedListeners.forEach(listener => listener(acceptedKeys))
}

export function subscribeArchivedBulkDeleteProgress(listener: BulkDeleteProgressListener) {
  archivedBulkDeleteProgressListeners.add(listener)
  listener(archivedBulkDeleteProgress)
  return () => {
    archivedBulkDeleteProgressListeners.delete(listener)
  }
}

export function subscribeArchivedBulkDeleteDeleted(listener: BulkDeleteDeletedListener) {
  archivedBulkDeleteDeletedListeners.add(listener)
  return () => {
    archivedBulkDeleteDeletedListeners.delete(listener)
  }
}

export function resetArchivedConversationsSettingsStateForTest() {
  cleanupNoticePending = true
  archivedCleanupListeners.clear()
  archivedCleanupFailedKeys.clear()
  archivedBulkDeleteProgress = null
  archivedBulkDeletedKeys.clear()
  archivedBulkDeleteProgressListeners.clear()
  archivedBulkDeleteDeletedListeners.clear()
}

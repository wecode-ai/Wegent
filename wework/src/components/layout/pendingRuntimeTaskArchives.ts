const RUNTIME_ARCHIVE_UNDO_DELAY_MS = 8_000

interface PendingRuntimeTaskArchive {
  noticeOpen: boolean
  inFlight: boolean
  runArchive: () => Promise<void> | void
  timerId: number | null
}

export interface RuntimeTaskArchiveState {
  pending: PendingRuntimeTaskArchive | null
  confirmationActive: boolean
  inFlight: boolean
}

const EMPTY_ARCHIVE_STATE: RuntimeTaskArchiveState = {
  pending: null,
  confirmationActive: false,
  inFlight: false,
}

const pendingRuntimeTaskArchives = new Map<string, PendingRuntimeTaskArchive>()
const activeArchiveConfirmationKeys = new Set<string>()
const activeArchiveInFlightKeys = new Set<string>()
const archiveStateSnapshots = new Map<string, RuntimeTaskArchiveState>()
const pendingRuntimeTaskArchiveListeners = new Map<string, Set<() => void>>()
const activeArchiveHostKeyListeners = new Set<() => void>()
const activeArchiveHostKeyChangeListeners = new Set<(key: string, active: boolean) => void>()
let activeArchiveHostKeysSnapshot: ReadonlySet<string> = new Set()

function refreshActiveArchiveHostKeys(key: string) {
  const active =
    pendingRuntimeTaskArchives.has(key) ||
    activeArchiveConfirmationKeys.has(key) ||
    activeArchiveInFlightKeys.has(key)
  const had = activeArchiveHostKeysSnapshot.has(key)
  if (active === had) return
  const next = new Set(activeArchiveHostKeysSnapshot)
  if (active) next.add(key)
  else next.delete(key)
  activeArchiveHostKeysSnapshot = next
  activeArchiveHostKeyChangeListeners.forEach(listener => listener(key, active))
  activeArchiveHostKeyListeners.forEach(listener => listener())
}

function refreshArchiveStateSnapshot(key: string) {
  const pending = pendingRuntimeTaskArchives.get(key) ?? null
  const confirmationActive = activeArchiveConfirmationKeys.has(key)
  const inFlight = activeArchiveInFlightKeys.has(key) || pending?.inFlight === true
  if (!pending && !confirmationActive && !inFlight) {
    archiveStateSnapshots.delete(key)
    return
  }
  const previous = archiveStateSnapshots.get(key)
  if (
    previous &&
    previous.pending === pending &&
    previous.confirmationActive === confirmationActive &&
    previous.inFlight === inFlight
  ) {
    return
  }
  archiveStateSnapshots.set(key, { pending, confirmationActive, inFlight })
}

function notifyPendingRuntimeTaskArchive(key: string) {
  refreshArchiveStateSnapshot(key)
  refreshActiveArchiveHostKeys(key)
  pendingRuntimeTaskArchiveListeners.get(key)?.forEach(listener => listener())
}

export function subscribeActiveArchiveHostKeys(listener: () => void) {
  activeArchiveHostKeyListeners.add(listener)
  return () => {
    activeArchiveHostKeyListeners.delete(listener)
  }
}

export function subscribeActiveArchiveHostKeyChanges(
  listener: (key: string, active: boolean) => void
) {
  activeArchiveHostKeyChangeListeners.add(listener)
  return () => {
    activeArchiveHostKeyChangeListeners.delete(listener)
  }
}

export function getActiveArchiveHostKeys(): ReadonlySet<string> {
  return activeArchiveHostKeysSnapshot
}

export function subscribePendingRuntimeTaskArchive(
  key: string,
  listener: () => void,
  runArchive: () => Promise<void> | void
) {
  const pending = pendingRuntimeTaskArchives.get(key)
  if (pending) pending.runArchive = runArchive
  return observePendingRuntimeTaskArchive(key, listener)
}

export function observePendingRuntimeTaskArchive(key: string, listener: () => void) {
  const listeners = pendingRuntimeTaskArchiveListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  pendingRuntimeTaskArchiveListeners.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      pendingRuntimeTaskArchiveListeners.delete(key)
    }
  }
}

export function getRuntimeTaskArchiveState(key: string): RuntimeTaskArchiveState {
  return archiveStateSnapshots.get(key) ?? EMPTY_ARCHIVE_STATE
}

export function getPendingRuntimeTaskArchive(key: string) {
  return pendingRuntimeTaskArchives.get(key) ?? null
}

export function isRuntimeTaskArchiveHidden(key: string) {
  return pendingRuntimeTaskArchives.has(key) || activeArchiveInFlightKeys.has(key)
}

export function isRuntimeTaskArchiveConfirmationActive(key: string) {
  return activeArchiveConfirmationKeys.has(key)
}

export function setRuntimeTaskArchiveConfirmationActive(key: string, active: boolean) {
  const changed = active
    ? !activeArchiveConfirmationKeys.has(key)
    : activeArchiveConfirmationKeys.has(key)
  if (!changed) return
  if (active) activeArchiveConfirmationKeys.add(key)
  else activeArchiveConfirmationKeys.delete(key)
  notifyPendingRuntimeTaskArchive(key)
}

export function setRuntimeTaskArchiveInFlight(key: string, inFlight: boolean) {
  const changed = inFlight
    ? !activeArchiveInFlightKeys.has(key)
    : activeArchiveInFlightKeys.has(key)
  if (!changed) return
  if (inFlight) activeArchiveInFlightKeys.add(key)
  else activeArchiveInFlightKeys.delete(key)
  notifyPendingRuntimeTaskArchive(key)
}

export function isRuntimeTaskArchiveHostActive(key: string) {
  return (
    pendingRuntimeTaskArchives.has(key) ||
    activeArchiveConfirmationKeys.has(key) ||
    activeArchiveInFlightKeys.has(key)
  )
}

export function schedulePendingRuntimeTaskArchive(
  key: string,
  runArchive: () => Promise<void> | void
) {
  const existing = pendingRuntimeTaskArchives.get(key)
  if (existing && existing.timerId !== null) {
    window.clearTimeout(existing.timerId)
  }
  const pending: PendingRuntimeTaskArchive = {
    noticeOpen: true,
    inFlight: false,
    runArchive,
    timerId: window.setTimeout(() => {
      const current = pendingRuntimeTaskArchives.get(key)
      if (!current || current.inFlight) return
      const inFlightEntry: PendingRuntimeTaskArchive = {
        ...current,
        noticeOpen: false,
        inFlight: true,
        timerId: null,
      }
      pendingRuntimeTaskArchives.set(key, inFlightEntry)
      notifyPendingRuntimeTaskArchive(key)
      void Promise.resolve()
        .then(() => current.runArchive())
        .catch(() => {})
        .finally(() => {
          if (pendingRuntimeTaskArchives.get(key) === inFlightEntry) {
            pendingRuntimeTaskArchives.delete(key)
            notifyPendingRuntimeTaskArchive(key)
          }
        })
    }, RUNTIME_ARCHIVE_UNDO_DELAY_MS),
  }
  pendingRuntimeTaskArchives.set(key, pending)
  notifyPendingRuntimeTaskArchive(key)
}

export function undoPendingRuntimeTaskArchive(key: string) {
  const pending = pendingRuntimeTaskArchives.get(key)
  if (!pending || pending.inFlight) return
  if (pending.timerId !== null) {
    window.clearTimeout(pending.timerId)
  }
  pendingRuntimeTaskArchives.delete(key)
  notifyPendingRuntimeTaskArchive(key)
}

export function dismissPendingRuntimeTaskArchiveNotice(key: string) {
  const pending = pendingRuntimeTaskArchives.get(key)
  if (!pending || !pending.noticeOpen) return
  pendingRuntimeTaskArchives.set(key, { ...pending, noticeOpen: false })
  notifyPendingRuntimeTaskArchive(key)
}

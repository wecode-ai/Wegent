import type { UncertainCloudUnlink } from '@/api/cloudTaskUnlink'
import type { RuntimeProjectSpaceRef, RuntimeTaskAddress } from '@/types/api'

// Cache reads can evict or rediscover a project during a write. Only confirmed
// selections supersede a writer receipt or verification of a lost receipt.
export class UnlinkQueue {
  readonly requests = new Map<string, Promise<void>>()
  tail?: Promise<void>
  failure?: DOMException
  cancel!: () => void
  readonly cancelled = new Promise<void>(resolve => {
    this.cancel = resolve
  })
}
export const pendingUnlinks = new Map<string, UnlinkQueue>()
export const uncertainUnlinks = new Map<
  string,
  {
    retry?: Promise<void>
    uncertain: UncertainCloudUnlink
    project: RuntimeProjectSpaceRef
    itemId?: string
  }
>()
export const projectSpaceByRuntimeTask = new Map<string, RuntimeProjectSpaceRef>()
// Board snapshots include retained links. Check cleared tasks by key without
// walking their history on every board refresh.
export const clearedTaskSelections = new Map<string, number>()

export function runtimeTaskKey(task: RuntimeTaskAddress): string {
  return `${task.deviceId}\0${task.taskId}`
}

export function cancelPendingUnlinks(key: string) {
  pendingUnlinks.get(key)?.cancel()
  pendingUnlinks.delete(key)
}

export function clearTaskProjectSelection(task: RuntimeTaskAddress) {
  const key = runtimeTaskKey(task)
  cancelPendingUnlinks(key)
  uncertainUnlinks.delete(key)
  setSelectionCleared(key, false)
  projectSpaceByRuntimeTask.delete(key)
}

let selectionSession = 0
export function projectSelectionSession() {
  return selectionSession
}

export function clearSessionProjectSelections() {
  selectionSession++
  for (const queue of pendingUnlinks.values()) queue.cancel()
  pendingUnlinks.clear()
  uncertainUnlinks.clear()
  clearedTaskSelections.clear()
  projectSpaceByRuntimeTask.clear()
}

// Offline local changes cannot update the cloud writer. Remember only the
// explicit empty selection, never a grant or a copy of the Issue.
let owner: string | undefined
let reconnectOwner: string | undefined
export function setProjectSelectionOwner(scope: string | undefined, reconnect?: string) {
  if (owner === scope && reconnectOwner === reconnect) return
  clearSessionProjectSelections()
  owner = scope
  reconnectOwner = reconnect
}

function storageKey(key: string, scope = owner) {
  return 'wework:unbound:' + JSON.stringify([scope, key])
}

export function setSelectionCleared(key: string, cleared: boolean) {
  const clearedAt = Date.now()
  if (cleared) clearedTaskSelections.set(key, clearedAt)
  else clearedTaskSelections.delete(key)
  if (!owner) return
  try {
    if (cleared) {
      localStorage.setItem(storageKey(key), String(clearedAt))
      // Mirror only a negative marker to the known reconnecting account.
      // A signed-out user has no reconnect owner.
      if (reconnectOwner) localStorage.setItem(storageKey(key, reconnectOwner), String(clearedAt))
    } else localStorage.removeItem(storageKey(key))
  } catch (error) {
    console.warn('[Wework] Task selection could only be updated in memory', error)
  }
}

export function selectionClearedAt(task: RuntimeTaskAddress): number | undefined {
  if (task.projectSession) return
  const key = runtimeTaskKey(task)
  const cached = clearedTaskSelections.get(key)
  if (cached !== undefined || !owner) return cached
  const stored = localStorage.getItem(storageKey(key))
  if (stored === null) return
  // A legacy flag has no ordering information. Require a live binding event.
  const timestamp = Number(stored)
  const clearedAt = Number.isSafeInteger(timestamp) && timestamp > 1 ? timestamp : Infinity
  clearedTaskSelections.set(key, clearedAt)
  projectSpaceByRuntimeTask.delete(key)
  return clearedAt
}

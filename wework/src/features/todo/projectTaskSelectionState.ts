import { useLayoutEffect } from 'react'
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
export const clearedTaskSelections = new Set<string>()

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
export function useProjectSelectionOwner(scope: string) {
  useLayoutEffect(() => {
    owner = scope
    return () => {
      clearSessionProjectSelections()
      owner = undefined
    }
  }, [scope])
}

function storageKey(key: string) {
  return 'wework:unbound:' + JSON.stringify([owner, key])
}

export function setSelectionCleared(key: string, cleared: boolean) {
  if (cleared) clearedTaskSelections.add(key)
  else clearedTaskSelections.delete(key)
  if (!owner) return
  try {
    if (cleared) localStorage.setItem(storageKey(key), '1')
    else localStorage.removeItem(storageKey(key))
  } catch (error) {
    console.warn('[Wework] Task selection could only be updated in memory', error)
  }
}

export function isTaskSelectionCleared(task: RuntimeTaskAddress) {
  if (task.projectSession) return false
  const key = runtimeTaskKey(task)
  if (!clearedTaskSelections.has(key)) {
    if (!owner || localStorage.getItem(storageKey(key)) !== '1') return false
    clearedTaskSelections.add(key)
    projectSpaceByRuntimeTask.delete(key)
  }
  return true
}

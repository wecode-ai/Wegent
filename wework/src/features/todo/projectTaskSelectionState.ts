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
    uncertain?: UncertainCloudUnlink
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
  forgetUnlink(key)
  setSelectionCleared(key, false)
  forgetSelectionRevision(key, 'local')
  forgetSelectionRevision(key, 'backend')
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
  if (cleared) clearedTaskSelections.add(key)
  else clearedTaskSelections.delete(key)
  if (!owner) return
  try {
    if (cleared) {
      localStorage.setItem(storageKey(key), '1')
      if (reconnectOwner) localStorage.setItem(storageKey(key, reconnectOwner), '1')
    } else localStorage.removeItem(storageKey(key))
  } catch (error) {
    console.warn('[Wework] Task selection could only be updated in memory', error)
  }
}

export function isSelectionCleared(task: RuntimeTaskAddress): boolean {
  if (task.projectSession) return false
  const key = runtimeTaskKey(task)
  if (clearedTaskSelections.has(key)) return true
  if (!owner || localStorage.getItem(storageKey(key)) === null) return false
  clearedTaskSelections.add(key)
  projectSpaceByRuntimeTask.delete(key)
  return true
}

type Store = RuntimeProjectSpaceRef['projectStore']

function revisionKey(key: string, store: Store, scope: string) {
  return 'wework:selection-revision:' + JSON.stringify([scope, key, store])
}

// An explicit bind can arrive with no open pane and no linked_at. The last
// read then predates this write and can no longer establish a lower bound.
export function forgetSelectionRevision(key: string, store: Store) {
  if (!owner) return
  try {
    localStorage.removeItem(revisionKey(key, store, owner))
    if (store === 'local' && reconnectOwner)
      localStorage.removeItem(revisionKey(key, store, reconnectOwner))
  } catch (error) {
    console.warn('[Wework] Could not discard the previous selection revision', error)
  }
}

// Both writers emit UTC. Preserve sub-millisecond precision and compare only
// revisions from the same store, never a server timestamp with the desktop clock.
function writerRevision(value?: string | null) {
  const parts = value?.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(?:Z|\+00:00)?$/
  )
  if (!parts || !Number.isFinite(Date.parse(parts[1] + 'Z'))) return
  return parts[1] + '.' + (parts[2] ?? '').padEnd(9, '0')
}

export function observeSelection(task: RuntimeTaskAddress, store: Store, linkedAt?: string | null) {
  const revision = writerRevision(linkedAt)
  if (!owner || !revision || task.projectSession) return
  const key = runtimeTaskKey(task)
  const save = (scope: string) => {
    const name = revisionKey(key, store, scope)
    const previous = localStorage.getItem(name)
    if (previous && writerRevision(previous) === previous && previous >= revision) return
    try {
      localStorage.setItem(name, revision)
    } catch (error) {
      // An outdated lower bound could make the cleared selection look new.
      if (previous) localStorage.removeItem(name)
      throw error
    }
  }
  try {
    save(owner)
    if (store === 'local' && reconnectOwner) save(reconnectOwner)
  } catch (error) {
    console.warn('[Wework] Could not persist the observed selection revision', error)
  }
}

export function selectionRevision(task: RuntimeTaskAddress, store: Store) {
  const previous = owner && localStorage.getItem(revisionKey(runtimeTaskKey(task), store, owner))
  if (!previous || writerRevision(previous) !== previous) return
  return (linkedAt?: string | null) => {
    const revision = writerRevision(linkedAt)
    return Boolean(revision && revision > previous)
  }
}

function pendingKey(key: string) {
  return 'wework:verify-unlink:' + JSON.stringify([owner, key])
}

// Persist only the target before the request can leave the device. After a
// session change the current owner's client can verify it, never replay DELETE.
export function stageUnlink(key: string, projectId: string, itemId?: string) {
  if (owner) localStorage.setItem(pendingKey(key), JSON.stringify({ projectId, itemId }))
}

export function forgetUnlink(key: string) {
  uncertainUnlinks.delete(key)
  if (!owner) return
  try {
    localStorage.removeItem(pendingKey(key))
  } catch (error) {
    console.warn('[Wework] Could not remove pending unlink', error)
  }
}

export function pendingVerification(key: string) {
  const active = uncertainUnlinks.get(key)
  if (active || !owner || pendingUnlinks.has(key)) return active
  const stored = localStorage.getItem(pendingKey(key))
  if (stored === null) return
  const value = JSON.parse(stored)
  if (
    typeof value?.projectId !== 'string' ||
    !value.projectId ||
    (value.itemId !== undefined && typeof value.itemId !== 'string')
  )
    throw new Error('Invalid pending unlink target')
  uncertainUnlinks.set(key, {
    project: { projectStore: 'backend', projectId: value.projectId },
    itemId: value.itemId,
  })
  return uncertainUnlinks.get(key)
}

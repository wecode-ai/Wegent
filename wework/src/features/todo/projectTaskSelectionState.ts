import type { UncertainCloudUnlink } from '@/api/cloudTaskUnlink'
import type { RuntimeProjectSpaceRef, RuntimeTaskAddress } from '@/types/api'

// Cache reads can evict or rediscover a project during a write. Only confirmed
// selections supersede a writer receipt or verification of a lost receipt.
export class UnlinkQueue {
  readonly requests = new Map<string, Promise<void>>()
  tail?: Promise<void>
  failure?: unknown
  cancel!: () => void
  readonly cancelled = new Promise<void>(resolve => {
    this.cancel = resolve
  })
}
export const pendingUnlinks = new Map<string, UnlinkQueue>()
interface PendingUnlink {
  sending?: Promise<unknown>
  retry?: Promise<void>
  uncertain?: UncertainCloudUnlink
  project: RuntimeProjectSpaceRef
  itemId?: string
  superseded?: boolean
}
export const uncertainUnlinks = new Map<string, PendingUnlink>()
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
  setSelectionIntent(key, 'reset')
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

// Offline changes cannot update the cloud writer. Remember the selection
// intent, never a grant or a copy of the Issue.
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

export function setSelectionIntent(
  key: string,
  intent: Store | 'cleared' | 'reset',
  explicit = false
) {
  if (intent === 'cleared') clearedTaskSelections.add(key)
  else clearedTaskSelections.delete(key)
  if (!owner) return
  try {
    if (intent === 'cleared') {
      localStorage.setItem(storageKey(key), '1')
      if (reconnectOwner) localStorage.setItem(storageKey(key, reconnectOwner), '1')
      return
    }
    // A local reselect supersedes the clear, but the cloud may still
    // return the old Issue first. Keep its revision guard across reopens.
    if (intent === 'local') {
      if (explicit && reconnectOwner) recordLocalReselection(key, reconnectOwner)
      if (explicit && recordLocalReselection(key, owner)) return
      if (!explicit && localStorage.getItem(storageKey(key)) === 'local') return
    }
    if (intent === 'reset' && reconnectOwner)
      localStorage.removeItem(storageKey(key, reconnectOwner))
    localStorage.removeItem(storageKey(key))
  } catch (error) {
    console.warn('[Wework] Task selection could only be updated in memory', error)
  }
}

function recordLocalReselection(key: string, scope: string) {
  const name = storageKey(key, scope)
  const previous = localStorage.getItem(name)
  const pending = scope === owner ? uncertainUnlinks.get(key) : readUnlink(key, scope)
  if (!previous && !pending) return false
  if (pending && !pending.superseded) saveUnlink(key, { ...pending, superseded: true }, scope)
  if (previous !== 'local') localStorage.setItem(name, 'local')
  return true
}

export function selectionIntent(task: RuntimeTaskAddress) {
  if (task.projectSession) return
  const key = runtimeTaskKey(task)
  if (clearedTaskSelections.has(key)) return 'cleared'
  if (!owner) return
  const marker = localStorage.getItem(storageKey(key))
  if (marker === null) return
  if (marker === 'local') return 'local'
  clearedTaskSelections.add(key)
  projectSpaceByRuntimeTask.delete(key)
  return 'cleared'
}

export function isSelectionCleared(task: RuntimeTaskAddress): boolean {
  return selectionIntent(task) === 'cleared'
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

export function selectionRevision(task: RuntimeTaskAddress, store: Store, reselected: boolean) {
  const previous = owner && localStorage.getItem(revisionKey(runtimeTaskKey(task), store, owner))
  // A bind with the pane closed has no observed revision yet.
  if (reselected && previous === null) return () => true
  if (!previous || writerRevision(previous) !== previous) return
  return (linkedAt?: string | null) => {
    const revision = writerRevision(linkedAt)
    return Boolean(revision && (revision > previous || (reselected && revision === previous)))
  }
}

function pendingKey(key: string, scope = owner) {
  return 'wework:verify-unlink:' + JSON.stringify([scope, key])
}

// Persist only the target before the request can leave the device. After a
// session change the current owner's client can verify it, never replay DELETE.
function saveUnlink(key: string, { project, itemId, superseded }: PendingUnlink, scope = owner) {
  if (scope)
    localStorage.setItem(
      pendingKey(key, scope),
      JSON.stringify({ projectId: project.projectId, itemId, superseded })
    )
}

export function stageUnlink(key: string, project: RuntimeProjectSpaceRef, itemId?: string) {
  const pending: PendingUnlink = { project, itemId }
  saveUnlink(key, pending)
  uncertainUnlinks.set(key, pending)
  return pending
}

// A later write owns the selection, but cannot confirm an outstanding DELETE.
export function supersedeUnlink(key: string) {
  const pending = uncertainUnlinks.get(key) ?? pendingVerification(key)
  if (!pending || pending.superseded) return
  saveUnlink(key, { ...pending, superseded: true })
  pending.superseded = true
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
  if (active?.sending) return
  if (active || !owner || pendingUnlinks.has(key)) return active
  const pending = readUnlink(key, owner)
  if (pending) uncertainUnlinks.set(key, pending)
  return pending
}

function readUnlink(key: string, scope: string): PendingUnlink | undefined {
  const stored = localStorage.getItem(pendingKey(key, scope))
  if (stored === null) return
  const value = JSON.parse(stored)
  if (
    typeof value?.projectId !== 'string' ||
    !value.projectId ||
    (value.itemId !== undefined && typeof value.itemId !== 'string') ||
    (value.superseded !== undefined && typeof value.superseded !== 'boolean')
  )
    throw new Error('Invalid pending unlink target')
  return {
    project: { projectStore: 'backend', projectId: value.projectId },
    itemId: value.itemId,
    superseded: value.superseded,
  }
}

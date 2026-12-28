import type { UncertainCloudUnlink } from '@/api/cloudTaskUnlink'
import type { RuntimeProjectSpaceRef, RuntimeTaskAddress } from '@/types/api'

// Cache reads can evict or rediscover a project during a write. Only confirmed
// selections supersede a writer receipt or its unfinished local recovery.
export class UnlinkQueue {
  readonly requests = new Map<string, Promise<void>>()
  tail?: Promise<void>
  restoring = false
  failure?: DOMException
  cancel!: () => void
  readonly cancelled = new Promise<void>(resolve => {
    this.cancel = resolve
  })
}
export const pendingUnlinks = new Map<string, UnlinkQueue>()
export const pendingRestorations = new Map<
  string,
  { retry?: Promise<void>; uncertain?: UncertainCloudUnlink }
>()
export const projectSpaceByRuntimeTask = new Map<string, RuntimeProjectSpaceRef>()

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
  pendingRestorations.delete(key)
  projectSpaceByRuntimeTask.delete(key)
}

export function clearSessionProjectSelections() {
  for (const queue of pendingUnlinks.values()) queue.cancel()
  pendingUnlinks.clear()
  pendingRestorations.clear()
  projectSpaceByRuntimeTask.clear()
}

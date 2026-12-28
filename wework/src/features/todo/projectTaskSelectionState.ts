import type { RuntimeProjectSpaceRef, RuntimeTaskAddress } from '@/types/api'

// Cache reads can evict or rediscover a project during a write. Only confirmed
// selections supersede a writer receipt or its unfinished local recovery.
export const pendingUnlinks = new Map<string, Map<string, Promise<void>>>()
export const pendingRestorations = new Map<string, { retry?: Promise<void> }>()
export const projectSpaceByRuntimeTask = new Map<string, RuntimeProjectSpaceRef>()

export function runtimeTaskKey(task: RuntimeTaskAddress): string {
  return `${task.deviceId}\0${task.taskId}`
}

export function clearTaskProjectSelection(task: RuntimeTaskAddress) {
  const key = runtimeTaskKey(task)
  pendingUnlinks.delete(key)
  pendingRestorations.delete(key)
  projectSpaceByRuntimeTask.delete(key)
}

export function clearSessionProjectSelections() {
  pendingUnlinks.clear()
  pendingRestorations.clear()
  projectSpaceByRuntimeTask.clear()
}

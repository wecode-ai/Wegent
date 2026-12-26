import type { ConversationItem, RuntimeTaskSummary } from '@/types/runtime'

export function conversationPinTarget(item: ConversationItem | undefined) {
  if (!item?.pinThreadId) return null
  return {
    deviceId: item.projectStateDeviceId || item.address.deviceId,
    threadId: item.pinThreadId,
    pinned: item.pinned === true,
  }
}

// Match PC workbenchRuntimeHelpers.getRuntimeTaskThreadId, including pending tasks.
export function runtimeTaskThreadId(task: RuntimeTaskSummary): string | null {
  const explicit = task.threadId?.trim()
  if (explicit) return explicit
  const handle = [task.runtimeHandle?.threadId, task.runtimeHandle?.thread_id].find(
    value => typeof value === 'string' && value.trim()
  )
  if (typeof handle === 'string') return handle.trim()
  return task.runtime === 'codex' && !task.optimistic ? task.taskId.trim() || null : null
}

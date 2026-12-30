import type { ConversationItem, RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/runtime'

export function conversationPinTarget(item: ConversationItem | undefined) {
  if (!item?.pinThreadId) return null
  return {
    deviceId: item.projectStateDeviceId || item.address.deviceId,
    threadId: item.pinThreadId,
    pinned: item.pinned === true,
  }
}

// An executor address can carry its native thread only in the runtime handle.
export function runtimeAddressThreadId(
  task: Pick<RuntimeTaskAddress, 'threadId' | 'runtimeHandle'>
): string | undefined {
  const explicit = task.threadId?.trim()
  if (explicit) return explicit
  const handle = [task.runtimeHandle?.threadId, task.runtimeHandle?.thread_id].find(
    value => typeof value === 'string' && value.trim()
  )
  return typeof handle === 'string' ? handle.trim() : undefined
}

// Only pinning uses the PC's implicit thread for persisted Codex tasks.
export function runtimeTaskThreadId(task: RuntimeTaskSummary): string | null {
  const threadId = runtimeAddressThreadId(task)
  if (threadId) return threadId
  return task.runtime === 'codex' && !task.optimistic ? task.taskId.trim() || null : null
}

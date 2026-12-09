import type { RuntimeTaskAddress } from '@/types/api'
import { standInConversationTaskId } from '@/api/personalStandIn'

export function isStandInIdentityTask(task: Pick<RuntimeTaskAddress, 'runtimeHandle'>): boolean {
  const origin = task.runtimeHandle?.origin
  return Boolean(
    origin && typeof origin === 'object' && 'type' in origin && origin.type === 'stand_in_identity'
  )
}

export function isStandInConversationInstance(
  task: Pick<RuntimeTaskAddress, 'taskId' | 'runtimeHandle'>,
  identityTaskId: string
): boolean {
  if (task.taskId === identityTaskId) return true
  const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
  return (
    origin?.type === 'stand_in_identity' &&
    origin.runtimeTaskId === task.taskId &&
    origin.conversationIdentityTaskId === identityTaskId
  )
}

export function isStandInConversationTaskId(taskId: string, identityTaskId: string): boolean {
  if (taskId === identityTaskId) return true
  const prefix = `${identityTaskId}-session-`
  return taskId.startsWith(prefix) && /^[a-f0-9]{64}$/.test(taskId.slice(prefix.length))
}

export function isStandInMemoryReviewTask(
  task: Pick<RuntimeTaskAddress, 'runtimeHandle'>
): boolean {
  const origin = task.runtimeHandle?.origin
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return false
  const identity = origin as Record<string, unknown>
  return identity.type === 'stand_in_schedule' && identity.memoryReview === true
}

export function isStandInCoordinatorTask(task: Pick<RuntimeTaskAddress, 'runtimeHandle'>): boolean {
  const origin = task.runtimeHandle?.origin
  return Boolean(
    origin &&
    typeof origin === 'object' &&
    'type' in origin &&
    origin.type === 'stand_in_coordinator'
  )
}

export function suppressesRuntimeTaskCompletionReminder(
  task: Pick<RuntimeTaskAddress, 'runtimeHandle'>
): boolean {
  return isStandInCoordinatorTask(task) || isStandInMemoryReviewTask(task)
}

export function isPersonalStandInConversation(
  task: Pick<RuntimeTaskAddress, 'taskId' | 'runtimeHandle'>
): boolean {
  const origin = task.runtimeHandle?.origin
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return false
  const identity = origin as Record<string, unknown>
  const roleId = identity.standInId ?? undefined
  if (roleId !== undefined && (typeof roleId !== 'string' || !roleId)) return false
  return (
    identity.type === 'stand_in_identity' &&
    task.runtimeHandle?.standInIdentityHistorical !== true &&
    typeof identity.userId === 'number' &&
    Number.isSafeInteger(identity.userId) &&
    identity.userId >= 0 &&
    (identity.conversationScope == null || identity.conversationScope === 'collaboration') &&
    isStandInConversationInstance(
      task,
      standInConversationTaskId(
        identity.userId,
        roleId,
        identity.conversationScope === 'collaboration' ? 'collaboration' : undefined
      )
    )
  )
}

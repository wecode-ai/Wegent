import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import type { ConversationItem, RuntimeTaskSummary } from '@/types/runtime'
import { assistantConversationItem } from './mobileAssistant'
import { isPhoneLocalDeviceId } from './phoneDeviceId'
import { fromTaskLookup, taskAddress } from './work'

const messages = {
  completed: '任务已完成',
  failed: '任务执行失败',
  question: '任务需要你回复',
}

export type NotificationTarget = { scope: string; deviceId: string; taskId: string }

export function notificationScope(owner: 'phone' | 'backend', identity: string) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([owner, identity]))))
}

export function taskNotificationContent(
  { scope, deviceId, taskId }: NotificationTarget,
  kind: keyof typeof messages
) {
  // Only opaque routing fields may cross the lock screen boundary.
  return {
    title: messages[kind],
    body: '轻点查看会话',
    sound: 'default' as const,
    data: { type: 'task', scope, deviceId, taskId },
  }
}

export function taskNotificationTarget(
  data: Record<string, unknown>
): NotificationTarget | undefined {
  const { type, scope, deviceId, taskId } = data
  if (
    type === 'task' &&
    typeof scope === 'string' &&
    typeof deviceId === 'string' &&
    deviceId.trim() &&
    typeof taskId === 'string' &&
    taskId.trim()
  )
    return { scope, deviceId, taskId }
}

interface TapContext {
  scope?: string
  deviceName?: string
  readTask: (deviceId: string, taskId: string) => Promise<RuntimeTaskSummary | undefined>
  active: () => boolean
  open: (item: ConversationItem) => void
}

export function openTaskNotification(target: NotificationTarget, context: TapContext) {
  const { deviceId, taskId } = target
  const { scope, deviceName } = context
  // A foreign tap must be discarded even before this account discovers its devices.
  if (scope ? target.scope !== scope : !isPhoneLocalDeviceId(deviceId)) return 'discard'
  if (!scope || deviceName === undefined) return 'wait'
  return context.readTask(deviceId, taskId).then(task => {
    if (!context.active()) return
    if (
      !task ||
      task.taskId !== taskId ||
      task.status === 'archived' ||
      !task.runtime ||
      !task.workspacePath
    )
      throw new Error('原会话已不可用')
    // Only the authorized executor may supply a workspace and runtime handle.
    const address = taskAddress({ deviceId, workspacePath: task.workspacePath }, task)
    return context.open(
      fromTaskLookup(
        assistantConversationItem(address, task.title, deviceName),
        task,
        'notification'
      )
    )
  })
}

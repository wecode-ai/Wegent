import { Platform } from 'react-native'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import type { NotificationResponse } from 'expo-notifications'
import { abortableRuntimeRead } from '../../../wework/src/features/workbench/runtimeConversationReadCancellation'
import { throwIfAborted } from './mobileAbort'
import type { PendingTransport } from './pendingAssignment'

// Share one lazy native module load across concurrent delivery and tap listeners.
let loading: Promise<typeof import('expo-notifications')> | undefined
function notifications() {
  return (loading ??= import('expo-notifications').catch(error => {
    loading = undefined
    throw error
  }))
}

const channelId = 'task-updates'
const preferencesPath = '/v1/wework-notifications/preferences'
const messages = {
  completed: '任务已完成',
  failed: '任务执行失败',
  question: '任务需要你回复',
}

export type NotificationTarget = { scope: string; deviceId: string; taskId: string }

export function notificationScope(owner: 'phone' | 'backend', identity: string) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([owner, identity]))))
}

// The Backend owns the account setting. The standalone executor belongs to the phone profile.
export async function taskSystemPreference(
  scope: string,
  transport: PendingTransport | undefined,
  signal: AbortSignal,
  enabled?: boolean
): Promise<boolean> {
  if (transport) {
    throwIfAborted(signal)
    type Preferences = { tasks?: { system?: boolean } }
    const operation =
      enabled === undefined
        ? transport.get<Preferences>(preferencesPath, { signal, cache: 'no-store' })
        : transport.put?.<Preferences>(
            preferencesPath,
            { category: 'tasks', channel: 'system', enabled },
            signal
          )
    // Release the next batch even if a native HTTP read never settles on cancellation.
    const result = operation && (await abortableRuntimeRead(operation, signal))
    if (typeof result?.tasks?.system !== 'boolean') throw new Error('任务通知设置不可用')
    return result.tasks.system
  }
  const storage = await import('expo-secure-store')
  const key = 'wework.mobile.task-notifications.' + scope
  if (enabled !== undefined) {
    if (signal.aborted) throw new Error('本机环境已变化')
    await storage.setItemAsync(key, String(enabled), {
      keychainAccessible: storage.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    })
    return enabled
  }
  const value = await storage.getItemAsync(key)
  if (value === null || value === 'false') return false
  if (value !== 'true') throw new Error('任务通知设置不可用')
  return true
}

export async function taskNotificationPermission(ask: boolean) {
  const native = await notifications()
  if (Platform.OS === 'android' && Platform.Version >= 26) {
    const channel = await native.setNotificationChannelAsync(channelId, {
      name: '任务提醒',
      importance: native.AndroidImportance.HIGH,
    })
    if (!channel || channel.importance === native.AndroidImportance.NONE) return 'blocked'
  }
  let status = await native.getPermissionsAsync()
  if (ask && !status.granted && status.canAskAgain)
    status = await native.requestPermissionsAsync({ ios: { allowAlert: true, allowSound: true } })
  if (status.granted || status.ios?.status === native.IosAuthorizationStatus.PROVISIONAL)
    return 'granted'
  return status.canAskAgain ? 'ask' : 'blocked'
}

export async function deliverTaskReminder(
  target: NotificationTarget,
  kind: keyof typeof messages,
  stillEligible: () => boolean
) {
  const native = await notifications()
  if (!stillEligible()) return
  // Do not put transcript content, file paths, runtime handles or account details on the lock screen.
  await native.scheduleNotificationAsync({
    content: {
      title: messages[kind],
      body: '轻点查看会话',
      sound: 'default',
      data: { type: 'task', ...target },
    },
    trigger: Platform.OS === 'android' && Platform.Version >= 26 ? { channelId } : null,
  })
}

export async function listenForTaskTaps(
  signal: AbortSignal,
  open: (target: NotificationTarget) => void
) {
  const native = await notifications()
  if (signal.aborted) return
  let last: string | undefined
  const receive = (response: NotificationResponse | null) => {
    if (signal.aborted || response?.actionIdentifier !== native.DEFAULT_ACTION_IDENTIFIER) return
    const { identifier, content } = response.notification.request
    const data = content.data
    if (data?.type !== 'task' || !identifier || identifier === last) return
    last = identifier
    native.clearLastNotificationResponse()
    const { scope, deviceId, taskId } = data
    if (
      typeof scope === 'string' &&
      typeof deviceId === 'string' &&
      deviceId.trim() &&
      typeof taskId === 'string' &&
      taskId.trim()
    )
      open({ scope, deviceId, taskId })
  }
  const listener = native.addNotificationResponseReceivedListener(receive)
  signal.addEventListener('abort', () => listener.remove(), { once: true })
  receive(native.getLastNotificationResponse())
}

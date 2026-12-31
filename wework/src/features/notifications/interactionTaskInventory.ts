import type { TaskSource } from './NotificationTaskSourceContext'
import { logInteractionLoadFailure } from './interactionDiagnostics'
import {
  collectRuntimeTaskReminderItems,
  type RuntimeTaskReminderItem,
} from '@/features/workbench/runtimeTaskReminders'

/**
 * Sidebar visibility never defines which authorized executions can ask for a
 * decision. Discover each device's pending work through its authorized route.
 */
export async function readInteractionTaskInventory(source: TaskSource): Promise<{
  items: RuntimeTaskReminderItem[]
  failedDevices: Set<string>
  failedRequests: Set<string>
  refreshedDevices: Set<string>
  localIssueQuestionsPending?: boolean
}> {
  const api = source.services?.runtimeWorkApi
  if (!api)
    return {
      items: [],
      failedDevices: new Set(),
      failedRequests: new Set(),
      refreshedDevices: new Set(),
    }
  const localIdentity = await source.services?.getLocalRuntimeSidebarIdentity?.().catch(error => {
    logInteractionLoadFailure('local-identity', error)
    return null
  })
  const devices: Array<string | undefined> = [
    ...new Set([
      ...(localIdentity ? [localIdentity.deviceId] : []),
      ...(source.devices
        ?.filter(device => ['online', 'busy'].includes(device.status))
        .map(device => device.device_id) ?? []),
    ]),
  ]
  if (!devices.length) devices.push(undefined)
  const items: RuntimeTaskReminderItem[] = []
  const refreshedDevices = new Set<string>()
  const failedRequests = new Set<string>()
  const failedDevices = new Set(
    source.devices
      ?.filter(
        device => device.status === 'offline' && device.device_id !== localIdentity?.deviceId
      )
      .map(device => device.device_id)
  )
  let index = 0
  let localIssueQuestionsPending: boolean | undefined
  await Promise.all(
    Array.from({ length: Math.min(4, devices.length) }, async () => {
      while (index < devices.length) {
        const deviceId = devices[index++]
        try {
          const work = await api.listRuntimeWork({
            pendingOnly: true,
            preferCached: true,
            deviceId,
          })
          const found = collectRuntimeTaskReminderItems(work)
          if (localIdentity ? deviceId === localIdentity.deviceId : deviceId == null) {
            localIssueQuestionsPending = work.localIssueQuestionsPending
          }
          items.push(...found)
          if (deviceId) refreshedDevices.add(deviceId)
          for (const item of found) refreshedDevices.add(item.address.deviceId)
        } catch (error) {
          logInteractionLoadFailure('inventory', error, { deviceId })
          failedDevices.add(deviceId ?? '')
          failedRequests.add(deviceId ?? '')
        }
      }
    })
  )
  return {
    items,
    failedDevices,
    failedRequests,
    refreshedDevices,
    localIssueQuestionsPending,
  }
}

function discoveryTimestamp(value: RuntimeTaskReminderItem['task']['updatedAt']) {
  return typeof value === 'number' && !Number.isFinite(value) ? null : (value ?? null)
}

export function sameDiscoveryItems(
  previous: TaskSource['items'] | undefined,
  next: TaskSource['items'] | undefined
): boolean {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false
  return previous.every((item, index) => {
    const candidate = next[index]
    if (item === candidate) return true
    const turn = item.lifecycle?.turn
    const candidateTurn = candidate.lifecycle?.turn
    return (
      item.key === candidate.key &&
      (item.task.status ?? null) === (candidate.task.status ?? null) &&
      (item.lifecycle?.interactionStatus ?? null) ===
        (candidate.lifecycle?.interactionStatus ?? null) &&
      (item.task.interactionStatus ?? null) === (candidate.task.interactionStatus ?? null) &&
      discoveryTimestamp(item.task.updatedAt) === discoveryTimestamp(candidate.task.updatedAt) &&
      (turn?.id ?? null) === (candidateTurn?.id ?? null) &&
      (turn?.latestId ?? null) === (candidateTurn?.latestId ?? null) &&
      (turn?.phase ?? null) === (candidateTurn?.phase ?? null)
    )
  })
}

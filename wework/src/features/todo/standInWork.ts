import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import type { StandInInboxWork } from '@/api/standIn'
import { STAND_IN_DINGTALK_PROVIDER } from '@/api/personalStandIn'
import type { CollaborationProject } from '@wegent/collaboration'
import { standInOrigin } from '@/features/notifications/standInNotifications'
import { isStandInMemoryReviewTask } from '@/lib/runtime-task-visibility'
import { createStandInDirectChats } from '@/features/workbench/standInDirectChats'
import type { DeviceInfo } from '@/types/api'
import { inboxRuntimeItem } from './useStandInInbox'

/** Index direct chats during the work list pass, retaining the actual key after session changes. */
export function collectStandInOverview(
  items: RuntimeTaskReminderItem[],
  inbox: StandInInboxWork[],
  deviceId: string | undefined,
  projects: CollaborationProject[],
  devices: DeviceInfo[],
  userId: number
) {
  const chats = createStandInDirectChats<RuntimeTaskReminderItem>(devices, userId)
  const index = indexStandInWorkItems(items, inbox, deviceId, projects, chats.add)
  return {
    work: [...index.values()],
    findWork(device: string, task: string) {
      return index.get(`${device}\0${task}`) ?? index.get(`${chats.canonical(device)}\0${task}`)
    },
    findConversation: chats.findConversation,
  }
}

export function indexStandInWorkItems(
  items: RuntimeTaskReminderItem[],
  inbox: StandInInboxWork[],
  deviceId: string | undefined,
  projects: CollaborationProject[] = [],
  onConversation?: (item: RuntimeTaskReminderItem) => void
) {
  const inboxTaskIds = new Set(inbox.map(work => work.taskId))
  const hiddenMemoryReviewKeys = new Set<string>()
  const visible = items.filter(item => {
    if (isStandInMemoryReviewTask(item.task)) {
      hiddenMemoryReviewKeys.add(item.key)
      return false
    }
    const origin = item.task.runtimeHandle?.origin as Record<string, unknown> | undefined
    if (origin?.type === 'stand_in_identity') onConversation?.(item)
    const primaryDingTalk =
      origin?.standInId === '@primary' &&
      (origin.type === 'dingtalk_work' ||
        (origin.type === 'connection_work' && origin.sourceProvider === STAND_IN_DINGTALK_PROVIDER))
    return (
      !primaryDingTalk || (item.address.deviceId === deviceId && inboxTaskIds.has(item.task.taskId))
    )
  })
  const merged = new Map(
    visible.map(item => {
      const origin = standInOrigin(item)
      const project = projects.find(
        project =>
          project.id === origin?.cloudProjectId &&
          (project.project_store === 'local') === (origin?.projectStore === 'local')
      )
      return [item.key, { ...item, projectName: project?.name || item.projectName }]
    })
  )
  if (deviceId)
    for (const work of inbox.filter(work => work.messageCount > 0 || work.task)) {
      const key = `${deviceId}\0${work.taskId}`
      if (hiddenMemoryReviewKeys.has(key) || (work.task && isStandInMemoryReviewTask(work.task))) {
        hiddenMemoryReviewKeys.add(key)
        merged.delete(key)
        continue
      }
      merged.set(key, inboxRuntimeItem(work, deviceId, merged.get(key)))
    }
  return merged
}

export function standInWorkRole(item: RuntimeTaskReminderItem): string | null {
  const origin = item.task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (origin?.initiatedBy !== 'stand_in') return null
  return typeof origin.standInId === 'string' ? origin.standInId : '@primary'
}

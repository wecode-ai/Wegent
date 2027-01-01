import {
  assistantConversationItem,
  canReadAssistantDevice,
  indexAssistantDevices,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import {
  nextInventorySnapshot,
  conversationWorkspace,
  inboxWorkspace,
  taskAddress,
  type ListedWorkspace,
  type WorkspaceBinding,
} from '@/domain/work'
import type {
  ConversationItem,
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectRef,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/runtime'
import { reportReply } from '../../../wework/src/features/todo/standInHandoffModel'
import { inboxRuntimeItem } from '../../../wework/src/features/todo/standInInboxItem'
import { reportSource, type ReportRow } from '../../../wework/src/features/todo/standInReportModel'
import {
  standInState,
  standInOrigin,
  standInIndependentIssueOrigin,
} from '../../../wework/src/features/notifications/standInTaskState'
import type { RuntimeTaskReminderItem } from '../../../wework/src/features/workbench/runtimeTaskLifecycle/types'
import { isPhoneLocalDeviceId } from './localRuntime'
import type { RuntimeApi } from './runtimeApi'

type Inbox = Awaited<ReturnType<RuntimeApi['assistantInbox']>>
type Source = { deviceId: string; work?: RuntimeWorkListResponse; inbox?: Inbox }
export type ReportSnapshot = { items: RuntimeTaskReminderItem[]; failure?: unknown }
export type ReportIssueTarget = { id: string; projectId?: string; local?: boolean }

// Desktop report rows retain the original item. Keep mobile selection data off the RPC address.
type ReportItem = RuntimeTaskReminderItem & {
  binding?: WorkspaceBinding & { inventorySnapshot: number }
}

export function reportConversation(item: ReportItem, deviceName: string): ConversationItem {
  return {
    ...assistantConversationItem(item.address, item.task.title, deviceName),
    ...item.binding,
    projectName: item.projectName,
  }
}

export function reportIssue(item: RuntimeTaskReminderItem): ReportIssueTarget | undefined {
  const personal = standInIndependentIssueOrigin(item)
  if (personal) return { id: personal.loopItemId }
  const project = standInOrigin(item)
  if (!project) return
  const local = project.projectStore === 'local'
  // Never resolve a remote computer's local Issue against the phone's project store.
  if (local && !isPhoneLocalDeviceId(item.address.deviceId)) return
  return { id: project.loopItemId, projectId: project.cloudProjectId, local }
}

function belongsTo(
  task: RuntimeTaskSummary,
  assistant: MobileAssistant,
  deviceId: string,
  inbox = false
) {
  const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (origin?.deviceId != null && origin.deviceId !== deviceId) return false
  if (origin?.userId !== assistant.ownerId && (!inbox || origin?.userId != null)) return false
  if (!inbox && origin?.initiatedBy !== 'stand_in') return false
  if ((origin?.standInId ?? (inbox ? assistant.id : '@primary')) !== assistant.id) return false
  return (
    !(origin?.type === 'stand_in_schedule' && origin.memoryReview === true) &&
    !origin?.roleDelegation
  )
}

export function projectReport(assistant: MobileAssistant, source: Source) {
  const { deviceId, work, inbox } = source
  const visible = new Map<string, ReportItem>()
  const hidden = new Set<string>()
  const inventorySnapshot = nextInventorySnapshot()
  // Only retain candidate inbox bindings during the existing scan of this device.
  const inboxTasks = new Map<string, ListedWorkspace | undefined>()
  if (deviceId === assistant.deviceId)
    for (const row of inbox?.items ?? []) if (row.task) inboxTasks.set(row.taskId, undefined)
  function add(workspace: RuntimeDeviceWorkspace, project: RuntimeProjectRef | null) {
    if (workspace.deviceId !== deviceId) return
    const metadata = { ...workspace, tasks: [] }
    const binding = { ...conversationWorkspace(workspace, project), inventorySnapshot }
    for (const task of workspace.tasks) {
      const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (origin?.type === 'stand_in_schedule' && origin.memoryReview === true)
        hidden.add(task.taskId)
      if (inboxTasks.has(task.taskId)) {
        if (!inboxTasks.get(task.taskId))
          inboxTasks.set(task.taskId, { ...binding, address: taskAddress(workspace, task) })
        continue
      }
      if (!belongsTo(task, assistant, deviceId) || origin?.inboxWorkId) continue
      const item = {
        key: deviceId + '\0' + task.taskId,
        task,
        address: taskAddress(workspace, task),
        binding,
        projectName: project?.name ?? workspace.label ?? '',
        workspace: metadata,
      }
      // Match StandInOverviewPage: only owned Issues follow a role across devices.
      if (
        deviceId !== assistant.deviceId &&
        !standInIndependentIssueOrigin(item) &&
        !standInOrigin(item)
      )
        continue
      if (reportSource(item)) visible.set(task.taskId, item)
    }
  }
  if (work) {
    for (const p of work.projects) for (const w of p.deviceWorkspaces) add(w, p.project)
    for (const w of work.chats) add(w, null)
  }
  // Only the account-filtered inbox can supply a connection's title, error and result.
  if (deviceId === assistant.deviceId)
    for (const row of inbox?.items ?? []) {
      visible.delete(row.taskId)
      if (
        row.roleId !== assistant.id ||
        hidden.has(row.taskId) ||
        (!row.task && !(row.messageCount > 0))
      )
        continue
      if (
        row.task &&
        (row.task.taskId !== row.taskId || !belongsTo(row.task, assistant, deviceId, true))
      )
        continue
      if (!row.id) continue
      const item = inboxRuntimeItem(
        { ...row, id: row.id, source: { ...row.source, name: row.source?.name ?? '' } },
        deviceId
      )
      if (!row.task) {
        visible.set(row.taskId, item)
        continue
      }
      item.address = taskAddress(item.workspace, row.task)
      const binding = inboxWorkspace(
        item.address,
        inboxTasks.get(row.taskId),
        assistant.ownerId,
        assistant.id
      )
      if (binding) visible.set(row.taskId, { ...item, binding: { ...binding, inventorySnapshot } })
    }
  return [...visible.values()]
}

export async function loadAssistantReport(
  api: Pick<RuntimeApi, 'assistantRuntimeWork' | 'assistantInbox'>,
  assistant: MobileAssistant,
  devices: DeviceInfo[],
  signal: AbortSignal,
  showCurrent?: (snapshot: ReportSnapshot) => void
): Promise<ReportSnapshot> {
  const { deviceId, ownerId, settings } = assistant
  const hosts = new Set([deviceId])
  if (assistant.id !== '@primary' && Array.isArray(settings?.previousExecutionDevices)) {
    for (const id of settings.previousExecutionDevices)
      if (typeof id === 'string' && isPhoneLocalDeviceId(id) === isPhoneLocalDeviceId(deviceId))
        hosts.add(id)
  }
  const byId = indexAssistantDevices(devices)
  let current: RuntimeTaskReminderItem[] = []
  const earlier: RuntimeTaskReminderItem[] = []
  let failure: unknown
  for (const host of hosts) {
    if (signal.aborted) break
    const device = byId.get(host)
    if (!canReadAssistantDevice(device)) {
      failure ??= new Error('执行设备不可用')
      continue
    }
    const [work, inbox] = await Promise.allSettled([
      api.assistantRuntimeWork(host, device?.name ?? host, signal),
      host === deviceId ? api.assistantInbox(ownerId, host, signal) : undefined,
    ])
    if (signal.aborted) break
    if (work.status === 'rejected') failure ??= work.reason
    if (inbox.status === 'rejected') failure ??= inbox.reason
    const list = inbox.status === 'fulfilled' ? inbox.value : undefined
    failure ??= list?.sourceErrors?.[0]?.error
    const rows = projectReport(assistant, {
      deviceId: host,
      work: work.status === 'fulfilled' ? work.value : undefined,
      inbox: list,
    })
    if (host === deviceId) {
      current = sortByUpdate(rows)
      if (hosts.size > 1 && current.length) showCurrent?.({ items: current, failure })
    } else {
      for (const item of rows) earlier.push(item)
    }
  }
  const items = earlier.length ? sortByUpdate(current.concat(earlier)) : current
  return { items, failure }
}

function sortByUpdate(items: RuntimeTaskReminderItem[]) {
  const times = new Map(items.map(item => [item, standInState(item).updatedAt]))
  return items.sort((a, b) => times.get(b)!.localeCompare(times.get(a)!))
}

export async function readReportPreview(api: Pick<RuntimeApi, 'getTranscript'>, row: ReportRow) {
  const { deviceId, taskId } = row.item.address
  const { start, end } = row.latest
  if (start == null || row.latest.current || row.error) return
  const page = await api.getTranscript({ deviceId, taskId }, { limit: 12 })
  if (page.taskId !== taskId) throw new Error('任务记录不匹配')
  return reportReply(page.messages, start, end)
}

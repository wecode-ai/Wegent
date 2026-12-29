import {
  assistantConversationItem,
  canReadAssistantDevice,
  type AssistantConfigurationProposal,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import { allWorkspaces, flattenConversations } from '@/domain/work'
import type { ConversationItem, DeviceInfo, RuntimeTaskSummary } from '@/types/runtime'
import type { RuntimeApi } from './runtimeApi'

export type AssistantWorkState = 'waiting' | 'running' | 'completed' | 'idle'
type WorkSource = Awaited<ReturnType<RuntimeApi['assistantWork']>>
type InboxRow = WorkSource['inbox']['items'][number]

export interface AssistantWorkRow {
  key: string
  assistant: MobileAssistant
  state: AssistantWorkState
  item: ConversationItem
}

export interface AssistantProposalRow {
  key: string
  assistant: MobileAssistant
  proposal: AssistantConfigurationProposal
}

function workState(task: RuntimeTaskSummary | undefined, inbox?: InboxRow): AssistantWorkState {
  if (task?.status === 'archived') return 'completed'
  if (task?.interactionStatus) return 'waiting'
  const origin = task?.runtimeHandle?.origin as Record<string, unknown> | undefined
  const status = inbox ? (inbox.task ? undefined : inbox.status) : origin?.inboxStatus
  if (status === 'pending' || status === 'needs_grouping') return 'waiting'
  if (status === 'sending') return 'running'
  if (status === 'sent') return 'completed'
  if (status === 'failed') return 'idle'
  if (task?.executionState) {
    return task.executionState.phase !== 'idle'
      ? 'running'
      : task.executionState.outcome === 'succeeded'
        ? 'completed'
        : 'idle'
  }
  if (task?.running || task?.status === 'running' || task?.status === 'queued') return 'running'
  return task?.status === 'succeeded' || task?.status === 'completed' ? 'completed' : 'idle'
}

export function projectAssistantWork(
  assistants: readonly MobileAssistant[],
  source: Partial<WorkSource>,
  deviceName: string
): AssistantWorkRow[] {
  const host = assistants[0]
  if (!host) return []
  const { ownerId, deviceId } = host
  const roles = new Map(assistants.map(assistant => [assistant.id, assistant]))
  const inbox = new Map(source.inbox?.items.map(row => [row.taskId, row]))
  const visible = new Map<string, AssistantWorkRow>()
  const items = new Map(
    (source.work ? flattenConversations(source.work) : [])
      .filter(item => item.address.deviceId === deviceId)
      .map(item => [item.address.taskId, item])
  )

  for (const workspace of source.work ? allWorkspaces(source.work) : []) {
    if (workspace.deviceId !== deviceId) continue
    for (const task of workspace.tasks) {
      const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (origin?.initiatedBy !== 'stand_in' || origin.userId !== ownerId) continue
      if (origin.deviceId != null && origin.deviceId !== deviceId) continue
      if (
        origin.standInId === '@primary' &&
        (origin.type === 'dingtalk_work' ||
          (origin.type === 'connection_work' &&
            origin.sourceProvider === '@wegent/dsh-connection-dingtalk/dingtalk')) &&
        !inbox.has(task.taskId)
      )
        continue
      const assistant = roles.get(
        typeof origin.standInId === 'string' ? origin.standInId : '@primary'
      )
      const item = items.get(task.taskId)
      if (!assistant || !item) continue
      const key = JSON.stringify([deviceId, task.taskId])
      visible.set(task.taskId, {
        key,
        assistant,
        item,
        state: workState(task),
      })
    }
  }

  for (const row of inbox.values()) {
    if (!(row.messageCount > 0) && !row.task) continue
    const assistant = roles.get(row.roleId)
    const task = row.task ?? undefined
    const origin = task?.runtimeHandle?.origin as Record<string, unknown> | undefined
    if (
      !assistant ||
      (task && task.taskId !== row.taskId) ||
      (origin?.userId != null && origin.userId !== ownerId) ||
      (origin?.deviceId != null && origin.deviceId !== deviceId)
    )
      continue
    const existing = visible.get(row.taskId)
    const address = {
      deviceId,
      taskId: row.taskId,
      runtime: task?.runtime,
      threadId: task?.threadId,
      workspacePath: task?.workspacePath,
      workspaceKind: task?.workspaceKind,
      runtimeHandle: task?.runtimeHandle,
    }
    const item = assistantConversationItem(
      task ? address : (existing?.item.address ?? address),
      row.title,
      deviceName
    )
    visible.set(row.taskId, {
      key: JSON.stringify([deviceId, row.taskId]),
      assistant,
      state: workState(task, row),
      item: {
        ...item,
        ...(existing
          ? {
              projectKey: existing.item.projectKey,
              projectStateDeviceId: existing.item.projectStateDeviceId,
              sourceWorkspacePath: existing.item.sourceWorkspacePath,
            }
          : { unlistedInboxTask: { ownerId, roleId: row.roleId } }),
        projectName: row.source?.name ?? existing?.item.projectName ?? null,
        updatedAt: new Date(task?.updatedAt ?? row.updatedAt).getTime() || 0,
      },
    })
  }
  return [...visible.values()]
}

export async function loadAssistantWorkOverview(
  api: Pick<RuntimeApi, 'assistantRuntimeWork' | 'assistantInbox' | 'assistantProposal'>,
  assistants: readonly MobileAssistant[],
  devices: DeviceInfo[]
) {
  const hosts = new Map<string, { name: string; assistants: MobileAssistant[] }>()
  const devicesById = new Map(
    devices.flatMap(device => [
      [device.device_id, device] as const,
      ...(device.execution_target_id ? [[device.execution_target_id, device] as const] : []),
    ])
  )
  for (const assistant of assistants) {
    const device = devicesById.get(assistant.deviceId)
    if (!canReadAssistantDevice(device)) continue
    const key = JSON.stringify([assistant.ownerId, assistant.deviceId])
    const host = hosts.get(key)
    if (host) host.assistants.push(assistant)
    else hosts.set(key, { name: device?.name ?? assistant.deviceId, assistants: [assistant] })
  }
  const availableHosts = [...hosts.values()]
  const readable = availableHosts.flatMap(host => host.assistants)
  const [work, proposals] = await Promise.all([
    Promise.allSettled(
      availableHosts.map(async host => {
        const { ownerId, deviceId } = host.assistants[0]
        const [work, inbox] = await Promise.allSettled([
          api.assistantRuntimeWork(deviceId, host.name),
          api.assistantInbox(ownerId, deviceId),
        ])
        const source = {
          work: work.status === 'fulfilled' ? work.value : undefined,
          inbox: inbox.status === 'fulfilled' ? inbox.value : undefined,
        }
        return {
          rows: projectAssistantWork(host.assistants, source, host.name),
          incomplete: !source.work || !source.inbox || source.inbox.sourceErrors.length > 0,
        }
      })
    ),
    Promise.allSettled(
      readable.map(async assistant => {
        const { id, ownerId, deviceId } = assistant
        const proposal = await api.assistantProposal(
          ownerId,
          deviceId,
          id === '@primary' ? undefined : id
        )
        if (!proposal || proposal.status !== 'pending') return null
        if (
          proposal.settings.userId !== ownerId ||
          proposal.settings.executionDeviceId !== deviceId ||
          (proposal.roleId ?? '@primary') !== id
        )
          throw new Error('助理提案归属与目标设备不匹配')
        return { assistant, proposal, key: JSON.stringify([deviceId, proposal.id]) }
      })
    ),
  ])
  const incomplete = new Set<MobileAssistant>()
  const rows = work.flatMap((result, index) => {
    if (result.status === 'rejected' || result.value.incomplete) {
      for (const assistant of availableHosts[index].assistants) incomplete.add(assistant)
    }
    return result.status === 'fulfilled' ? result.value.rows : []
  })
  const pending = new Map<string, AssistantProposalRow>()
  for (const [index, result] of proposals.entries()) {
    if (result.status === 'rejected') incomplete.add(readable[index])
    else if (result.value) pending.set(result.value.key, result.value)
  }
  return {
    rows: rows.sort((left, right) => right.item.updatedAt - left.item.updatedAt),
    proposals: [...pending.values()],
    incomplete,
  }
}

import type { RuntimeTaskReminderItem } from '../workbench/runtimeTaskLifecycle/types'

export interface ReportInboxWork {
  id: string
  taskId: string
  roleId: string
  title: string
  source: { providerId?: string; name: string }
  status: 'pending' | 'needs_grouping' | 'sending' | 'sent' | 'failed'
  updatedAt: string
  messageCount: number
  latestMessage?: { text?: string } | null
  task?: RuntimeTaskReminderItem['task'] | null
  error?: string | null
}

export function inboxRuntimeItem(
  work: ReportInboxWork,
  deviceId: string,
  runtimeItem?: RuntimeTaskReminderItem
): RuntimeTaskReminderItem {
  // The backend task summary is account-filtered. Runtime snapshots may predate
  // that projection and cannot replace its title or error.
  const task = work.task ?? {
    taskId: work.taskId,
    title: work.title,
    runtime: 'unassigned',
    workspacePath: '',
    status: work.status === 'sent' ? 'done' : 'pending',
    running: false,
    updatedAt: work.updatedAt,
  }
  const origin = {
    ...(task.runtimeHandle?.origin as Record<string, unknown>),
    initiatedBy: 'stand_in',
    standInId: work.roleId,
    inboxWorkId: work.id,
    sourceProvider:
      work.source.providerId ??
      (task.runtimeHandle?.origin as Record<string, unknown> | undefined)?.sourceProvider,
    inboxStatus: work.task ? undefined : work.status,
    previewText: work.latestMessage?.text ?? '',
    messageCount: work.messageCount,
  }
  return {
    key: `${deviceId}\0${work.taskId}`,
    address: { deviceId, taskId: work.taskId },
    task: {
      ...task,
      error: task.error ?? work.error,
      runtimeHandle: { ...task.runtimeHandle, origin },
    },
    projectName: work.source.name,
    lifecycle: runtimeItem?.lifecycle,
    workspace: { deviceId, available: true, workspacePath: task.workspacePath, tasks: [task] },
  }
}

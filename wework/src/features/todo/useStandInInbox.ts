import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { dequal } from 'dequal'
import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { StandInExecutorApi, StandInInboxWork } from '@/api/standIn'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'

export function inboxRuntimeItem(
  work: StandInInboxWork,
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

const emptyItems: StandInInboxWork[] = []

export function useStandInInbox(
  api: StandInExecutorApi | undefined,
  userId: number,
  deviceId?: string,
  enabled = true,
  connectionScope = '',
  poll = true
) {
  const scope = `${userId}:${deviceId}`
  const resourceScope = JSON.stringify([connectionScope, userId, deviceId])
  const resource = useMemo(() => {
    type Inbox = Awaited<ReturnType<StandInExecutorApi['inbox']>>
    const inbox: ReturnType<typeof createAsyncResource<Inbox>> = createAsyncResource(
      resourceScope,
      async () => {
        try {
          const response = await api!.inbox(userId, deviceId!)
          const previous = inbox.getSnapshot().data?.items ?? emptyItems
          return dequal(previous, response.items) ? { ...response, items: previous } : response
        } catch (error) {
          reportStandInError('load_inbox', error, deviceId)
          throw error
        }
      },
      {
        refreshIntervalMs: poll ? 3000 : undefined,
        refreshIntervalMode: 'after-settle',
        refreshOnSubscribe: true,
      }
    )
    return inbox
  }, [api, userId, deviceId, resourceScope, poll])
  const query = useSyncExternalStore(
    api && deviceId && (enabled || resource.getSnapshot().status === 'loading')
      ? resource.subscribe
      : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const refresh = () => {
    if (enabled && api && deviceId) void resource.reload()
  }
  return {
    ...query.data,
    scope: query.data ? scope : undefined,
    items: query.data?.items ?? emptyItems,
    sourceErrors: query.data?.sourceErrors ?? [],
    error:
      query.status === 'error'
        ? getStandInErrorMessage(query.error, 'load_assistant_inbox_failed')
        : null,
    refresh,
  }
}

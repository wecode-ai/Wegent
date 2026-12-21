import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { dequal } from 'dequal'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { WeworkInbox } from '@/api/notifications'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { isAppDevice, isUsableDevice } from '@/lib/device-capabilities'
import type { TaskSource } from './NotificationTaskSourceContext'
import { getWorkbenchDeviceIds } from '@/lib/workbench-device'
import { useTranslation } from '@/hooks/useTranslation'
import { assignmentKey, cloudAssignmentKey, standInOrigin } from './standInNotifications'

const EMPTY_ITEMS: RuntimeTaskReminderItem[] = []

/** The sidebar is a visibility projection, not the history of handled assignments. */
export function useStandInAssignmentTasks(
  inbox: WeworkInbox | null,
  source: TaskSource | null,
  accountKey: string,
  enabled: boolean
) {
  const { t } = useTranslation('common')
  const api = source?.services?.standInApi
  const identity = source?.services?.getLocalRuntimeSidebarIdentity
  const userId = source?.userId
  // Keep resolved history across refreshed inboxes with the same assignment and device IDs.
  const projected = useMemo(() => {
    const requests = (inbox?.items ?? []).flatMap(({ kind, payload }) => {
      const { projectId, itemId, humanAssignmentId } = payload
      return kind === 'issue_dispatch_assignment' && projectId && itemId && humanAssignmentId
        ? [{ projectId, itemId, humanAssignmentId }]
        : []
    })
    const online = (source?.devices ?? [])
      .filter(device => isUsableDevice(device) && !isAppDevice(device))
      .map(device => ({ id: device.device_id, aliases: getWorkbenchDeviceIds(device) }))
    return { requests, online }
  }, [inbox?.items, source?.devices])
  const [lookup, setLookup] = useState(projected)
  if (!dequal(lookup, projected)) setLookup(projected)
  const available = Boolean(enabled && api && identity && userId != null && lookup.requests.length)
  const scope = useMemo(() => {
    const keys = new Set(
      lookup.requests.map(request =>
        assignmentKey(request.projectId, request.itemId, request.humanAssignmentId)
      )
    )
    return { accountKey, userId, api, identity, ...lookup, keys }
  }, [accountKey, userId, api, identity, lookup])
  const items = source?.items
  const visibleKeys = useMemo(() => {
    if (!available || !items) return ''
    const visible = []
    for (const item of items) {
      const origin = standInOrigin(item)
      const key = origin && cloudAssignmentKey(origin)
      if (key && scope.keys.has(key)) visible.push(item.key)
    }
    return JSON.stringify(visible)
  }, [available, scope, items])
  const resource = useMemo(
    () =>
      createAsyncResource(
        scope.accountKey,
        async signal => {
          const { api, identity, userId, online, requests } = scope
          if (!api || !identity || userId == null)
            throw new Error('Executor identity is unavailable')
          const local = await identity()
          signal.throwIfAborted()
          if (!local) throw new Error('Executor identity is unavailable')
          // Other app devices cannot serve this RPC over the cloud relay.
          const targets = [
            ...new Set([
              local.deviceId,
              ...online
                .filter(device => !device.aliases.includes(local.deviceId))
                .map(device => device.id),
            ]),
          ]
          const results = await Promise.allSettled(
            targets.map(async deviceId => {
              try {
                const response = await api.assignmentTasks(userId, deviceId, requests)
                return response.items.map(task => ({
                  key: `${deviceId}\0${task.taskId}`,
                  address: { deviceId, taskId: task.taskId },
                  task,
                  workspace: {
                    deviceId,
                    available: true,
                    workspacePath: task.workspacePath,
                    tasks: [task],
                  },
                  projectName: '',
                }))
              } catch (cause) {
                reportStandInError('lookup_assignment_tasks', cause, deviceId)
                throw cause
              }
            })
          )
          const failureIndex = results.findIndex(result => result.status === 'rejected')
          const failure = results[failureIndex]
          return {
            items: results.flatMap(result => (result.status === 'fulfilled' ? result.value : [])),
            error:
              failure?.status === 'rejected'
                ? { cause: failure.reason, deviceId: targets[failureIndex] }
                : undefined,
          }
        },
        { refreshOnSubscribe: true }
      ),
    [scope]
  )
  const version = useMemo(() => ({ inbox, visibleKeys }), [inbox, visibleKeys])
  const subscribe = useCallback(
    (notify: () => void) => resource.subscribe(notify, version),
    [resource, version]
  )
  const query = useSyncExternalStore(
    available ? subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  // Keep already resolved versions for read receipts when delivery is disabled.
  const current = query.data
  const failure: { cause: unknown; deviceId?: string } | undefined = available
    ? query.status === 'error'
      ? { cause: query.error }
      : current?.error
    : undefined
  return {
    items: current?.items ?? EMPTY_ITEMS,
    pending: available && !current && (query.status === 'idle' || query.status === 'loading'),
    error: failure
      ? failure.deviceId
        ? t('standIn.errors.assignment_lookup_failed', {
            deviceId: failure.deviceId,
            error: getStandInErrorMessage(failure.cause),
          })
        : getStandInErrorMessage(failure.cause)
      : undefined,
  }
}

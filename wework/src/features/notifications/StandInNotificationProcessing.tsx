import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { LoaderCircle } from 'lucide-react'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import type { StandInNotification, StandInNotificationState } from './standInNotifications'
import { standInOrigin, standInState, standInVersion } from './standInNotifications'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInIcon } from '@wegent/collaboration'
import { NotificationFeedRow, type NotificationFeedRowProps } from './NotificationFeedRow'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import { Button } from '@/components/ui/button'
import { notificationTextFromMessages } from '@/features/workbench/runtimeTaskNotificationContent'
import { projectRuntimePaneTranscript } from '@/features/workbench/runtimeTaskLifecycle/projection'

/** Assignment execution remains here; human responses belong to the shared inbox. */
export function StandInNotificationProcessing({
  notification,
  rowProps,
  services,
  userId,
  onChanged,
}: {
  notification: StandInNotification
  rowProps: NotificationFeedRowProps
  services?: WorkbenchServices
  userId: number | null
  onChanged: () => Promise<unknown>
}) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [operationError, setError] = useState<string | null>(null)
  const [started, setStarted] = useState<{
    state: StandInNotificationState
    notificationVersion: string | null
  } | null>(null)
  const notifiedState = notification.payload.standIn
  const notificationVersion = notifiedState ? standInVersion(notifiedState) : null
  if (started && notifiedState && notificationVersion !== started.notificationVersion)
    setStarted(null)
  const state =
    started && (!notifiedState || started.notificationVersion === notificationVersion)
      ? started.state
      : notifiedState
  const actorName = notification.payload.actorName?.trim()
  const projectId = notification.payload.projectId
  const issueId = notification.payload.itemId
  const lookupError = notification.payload.standInLookupError
  const canStart =
    !state &&
    !notification.payload.standInLookupPending &&
    !lookupError &&
    services?.standInApi &&
    projectId &&
    issueId &&
    userId != null
  const completionVersion = state
    ? `${state.deviceId}:${state.taskId}:${standInVersion(state)}`
    : ''
  const completedDeviceId = state?.deviceId
  const completedTaskId = state?.taskId
  const completedStatus = state?.status
  const completedArchived = notification.runtimeItem?.task.status === 'archived'
  const runtimeApi = services?.runtimeWorkApi
  const summaryResource = useMemo(() => {
    if (
      !completedDeviceId ||
      !completedTaskId ||
      !completedStatus ||
      !['completed', 'failed', 'cancelled'].includes(completedStatus) ||
      !runtimeApi
    )
      return null
    return createAsyncResource(
      JSON.stringify([userId, notification.id, completionVersion]),
      async () => {
        const response = await runtimeApi.getRuntimeTranscript({
          deviceId: completedDeviceId,
          taskId: completedTaskId,
          limit: 20,
        })
        const transcript = projectRuntimePaneTranscript(response)
        const failure = completedStatus === 'failed' ? transcript.turns.at(-1)?.error : undefined
        return {
          version: completionVersion,
          text: failure
            ? getStandInErrorMessage(failure)
            : notificationTextFromMessages(response.messages)?.body || '',
        }
      }
    )
  }, [
    completedDeviceId,
    completedTaskId,
    completedStatus,
    runtimeApi,
    userId,
    notification.id,
    completionVersion,
  ])
  const summarySnapshot = useSyncExternalStore(
    !completedArchived && summaryResource ? summaryResource.subscribe : subscribeIdleResource,
    summaryResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const summary = summarySnapshot.data
  const error =
    operationError ??
    (summarySnapshot.status === 'error' ? getStandInErrorMessage(summarySnapshot.error) : null)

  const start = async () => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError(null)
    try {
      if (!services?.standInApi || !projectId || !issueId || userId == null)
        throw new Error(t('notifications.stand_in_unavailable'))
      const target =
        state?.deviceId || (await services.getLocalRuntimeSidebarIdentity?.())?.deviceId
      if (!target) throw new Error(t('notifications.stand_in_unavailable'))
      const origin = notification.runtimeItem ? standInOrigin(notification.runtimeItem) : null
      const address = await services.standInApi.run(
        projectId,
        issueId,
        userId,
        origin?.projectStore === 'local' ? 'local' : 'cloud',
        target,
        typeof origin?.standInId === 'string' ? origin.standInId : undefined
      )
      const result = await services.standInApi.readTask(address.deviceId, address.taskId)
      if (!result.success || !result.task)
        throw Object.assign(new Error(result.error || t('notifications.stand_in_unavailable')), {
          code: result.code,
        })
      setStarted({ state: standInState({ address, task: result.task }), notificationVersion })
      await onChanged()
    } catch (cause) {
      setError(getStandInErrorMessage(cause))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <section data-testid={`notification-processing-${notification.id}`}>
      <NotificationFeedRow
        {...rowProps}
        kind="issue_dispatch_assignment"
        avatarLabel={actorName}
        title={actorName || rowProps.title}
        event={actorName ? t('notifications.stand_in_assignment') : undefined}
        body={actorName ? rowProps.title : ''}
        badge={
          state ? (
            <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-text-secondary">
              {rowProps.badgeUnread && (
                <span className="h-1 w-1 shrink-0 rounded-full bg-text-primary">
                  <span className="sr-only">{rowProps.unreadLabel}：</span>
                </span>
              )}
              <StandInIcon className="h-3 w-3" />
              {t('notifications.stand_in_handling')}
            </span>
          ) : undefined
        }
        processing={
          state || canStart || error || lookupError ? (
            <div className="space-y-2">
              {state && (
                <span
                  data-testid={`notification-stand-in-status-${notification.id}`}
                  className="flex items-center gap-1.5 text-xs text-text-secondary"
                >
                  {t(`notifications.stand_in_${state.status}`)}
                  {state.status === 'running' && <LoaderCircle className="h-3 w-3 animate-spin" />}
                </span>
              )}
              {state?.summary && (
                <p className="line-clamp-2 text-sm text-text-secondary">
                  {getStandInErrorMessage(state.summary)}
                </p>
              )}
              {!state?.summary && summary?.version === completionVersion && summary.text && (
                <p className="line-clamp-2 text-sm text-text-secondary">{summary.text}</p>
              )}
              {(canStart || state?.status === 'failed') && (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid={`notification-stand-in-${canStart ? 'start' : 'retry'}-${notification.id}`}
                  disabled={busy}
                  onClick={() => void start()}
                >
                  <StandInIcon className="h-4 w-4" />
                  {t(canStart ? 'notifications.stand_in_delegate' : 'notifications.stand_in_retry')}
                </Button>
              )}
              {state?.status === 'waiting' && interactions && (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid={`notification-open-pending-${notification.id}`}
                  onClick={() =>
                    interactions.open(
                      interactions.pending.find(
                        item =>
                          item.task.address.deviceId === state.deviceId &&
                          item.task.address.taskId === state.taskId
                      )?.id
                    )
                  }
                >
                  {t('interactions.title')}
                </Button>
              )}
              {(error || lookupError) && (
                <p role="alert" className="text-sm text-status-error">
                  {error || lookupError}
                </p>
              )}
            </div>
          ) : undefined
        }
      />
    </section>
  )
}

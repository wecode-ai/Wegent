import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import { connectionEventSubscriptions } from '@/lib/runtime-connection-events'
import { preferredEventSubscription } from '@/lib/sidebar-event-state'
import { SidebarConnectionEventStatus } from './SidebarConnectionEventStatus'

import { SteppedDotSpinner } from '@/components/common/SteppedDotSpinner'
import {
  getRuntimeConversationQueuePaused,
  subscribeRuntimeConversation,
} from '@/features/workbench/runtimeConversationCache'
import { isRuntimeTaskRateLimitWaiting } from '@/features/workbench/useRuntimeTaskRateLimitWait'

import { memo, useMemo, useCallback, useSyncExternalStore } from 'react'
import { CirclePause, Hourglass, MessageCircleQuestionMark } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import {
  useRuntimeTaskLifecycleSelection,
  type RuntimeTaskLifecycleSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import type { RuntimeTaskPriorityReason } from './desktopSidebarTypes'
import { getRuntimeTaskTime } from './runtimeTaskSidebarHelpers'
import { formatRelativeSidebarTime } from './runtimeSidebarTime'
import { SidebarQueuedTaskStatus } from './DesktopSidebarWidgets'

function sameRowStatus(
  previous: ReturnType<typeof rowStatus>,
  next: ReturnType<typeof rowStatus>
): boolean {
  return (
    previous.running === next.running &&
    previous.waiting === next.waiting &&
    previous.hasActiveGoal === next.hasActiveGoal &&
    previous.eventRunning === next.eventRunning &&
    previous.eventSubscriptions === next.eventSubscriptions
  )
}

function rowStatus(snapshot: RuntimeTaskLifecycleSnapshot | null, task: RuntimeTaskSummary) {
  const eventTask = snapshot?.task ?? task
  const eventSubscriptions = eventTask.runtimeHandle?.connectionEventSubscriptions
  return {
    running: snapshot?.derived.shouldShowSidebarRunning === true,
    waiting: snapshot?.derived.shouldShowSidebarWaiting === true,
    hasActiveGoal: snapshot?.goalStatus === 'active',
    eventRunning: !!eventSubscriptions && isRuntimeTaskExecutionRunning(eventTask),
    eventSubscriptions,
  }
}

interface StatusProps {
  taskAddress: RuntimeTaskAddress
  task: RuntimeTaskSummary
  queued: boolean
  queuePosition: number | null
  priorityReason?: RuntimeTaskPriorityReason
  unread?: boolean
  nowMs?: number
}

export const SidebarRuntimeTaskStatus = memo(function SidebarRuntimeTaskStatus({
  taskAddress,
  task,
  queued,
  queuePosition,
  priorityReason,
  unread,
  nowMs,
}: StatusProps) {
  recordComponentRenderDiagnostic('sidebar-runtime-task-status')
  const { t } = useTranslation('common')
  const selectStatus = useCallback(
    (snapshot: RuntimeTaskLifecycleSnapshot | null) => rowStatus(snapshot, task),
    [task]
  )
  const { running, waiting, hasActiveGoal, eventRunning, eventSubscriptions } =
    useRuntimeTaskLifecycleSelection(taskAddress, selectStatus, sameRowStatus)
  const eventSubscription = useMemo(() => {
    const subscriptions = connectionEventSubscriptions(eventSubscriptions)
    return preferredEventSubscription(
      eventRunning
        ? subscriptions.filter(item => item.status === 'pending' || item.status === 'resuming_goal')
        : subscriptions
    )
  }, [eventRunning, eventSubscriptions])
  const conversationStatus = useTaskConversationStatus(taskAddress, running, queued)
  const showQueuePausedStatus = conversationStatus === 'paused'
  const showQueuedStatus = queued && !running
  const showWaitingStatus =
    !showQueuedStatus && !showQueuePausedStatus && (waiting || priorityReason === 'waiting')
  const queuedLabel = showQueuedStatus ? t('workbench.runtime_task_queued') : ''
  return (
    <span className="flex size-8 items-center justify-center">
      {showQueuedStatus ? (
        <SidebarQueuedTaskStatus
          taskId={task.taskId}
          position={queuePosition}
          label={
            queuePosition
              ? `${queuedLabel} · ${t('workbench.runtime_task_queue_position', 'Position {{position}}', { position: queuePosition })}`
              : queuedLabel
          }
        />
      ) : showQueuePausedStatus ? (
        <Tooltip label={t('workbench.runtime_task_queue_paused')}>
          <span
            data-testid={`runtime-local-task-queue-paused-${task.taskId}`}
            role="status"
            aria-label={t('workbench.runtime_task_queue_paused')}
            className="flex size-8 items-center justify-center"
          >
            <CirclePause
              className="h-4 w-4 text-[rgb(var(--color-sidebar-text-muted))]"
              aria-hidden="true"
            />
          </span>
        </Tooltip>
      ) : showWaitingStatus ? (
        <Tooltip
          label={t('workbench.priority_filter_waiting')}
          testId={`runtime-local-task-waiting-tooltip-${task.taskId}`}
        >
          <span
            data-testid={`runtime-local-task-waiting-${task.taskId}`}
            role="status"
            aria-label={t('workbench.priority_filter_waiting')}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[rgb(var(--color-sidebar-attention))]"
          >
            <MessageCircleQuestionMark className="h-4 w-4" aria-hidden="true" />
          </span>
        </Tooltip>
      ) : eventSubscription ? (
        <SidebarConnectionEventStatus subscription={eventSubscription} taskId={task.taskId} />
      ) : running ? (
        <RunningStatus
          rateLimitWaiting={conversationStatus === 'rate-limit'}
          task={task}
          hasActiveGoal={hasActiveGoal}
        />
      ) : unread ? (
        <Tooltip label={t('workbench.runtime_task_unread', '未读')}>
          <span
            data-testid={`runtime-local-task-unread-dot-${task.taskId}`}
            aria-label={t('workbench.runtime_task_unread', '未读')}
            className="h-1.5 w-1.5 rounded-full bg-primary"
          />
        </Tooltip>
      ) : (
        formatRelativeSidebarTime(getRuntimeTaskTime(task), nowMs)
      )}
    </span>
  )
})

function RunningStatus({
  rateLimitWaiting,
  task,
  hasActiveGoal,
}: Pick<StatusProps, 'task'> & { hasActiveGoal: boolean; rateLimitWaiting: boolean }) {
  const { t } = useTranslation('common')
  return rateLimitWaiting ? (
    <Tooltip label={t('workbench.runtime_task_rate_limit_wait')}>
      <span
        data-testid={`runtime-local-task-rate-limit-wait-${task.taskId}`}
        role="status"
        aria-label={t('workbench.runtime_task_rate_limit_wait')}
        className="flex size-8 items-center justify-center"
      >
        <Hourglass
          className="h-4 w-4 text-[rgb(var(--color-sidebar-text-muted))]"
          aria-hidden="true"
        />
      </span>
    </Tooltip>
  ) : (
    <Tooltip
      label={
        hasActiveGoal
          ? t('workbench.runtime_task_running_with_goal')
          : t('workbench.runtime_task_running')
      }
    >
      <span
        data-testid={`runtime-local-task-running-${task.taskId}`}
        role="status"
        aria-label={
          hasActiveGoal
            ? t('workbench.runtime_task_running_with_goal')
            : t('workbench.runtime_task_running')
        }
        className="flex size-8 items-center justify-center"
      >
        <span
          data-testid={hasActiveGoal ? `runtime-local-task-goal-dot-${task.taskId}` : undefined}
          className="relative inline-flex h-4 w-4 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))]"
          aria-hidden="true"
        >
          <SteppedDotSpinner
            className="h-full w-full"
            goalCenterTestId={
              hasActiveGoal ? `runtime-local-task-goal-center-${task.taskId}` : undefined
            }
          />
        </span>
      </span>
    </Tooltip>
  )
}

function useTaskConversationStatus(address: RuntimeTaskAddress, running: boolean, queued: boolean) {
  const stableAddress = useMemo<RuntimeTaskAddress>(
    () => ({
      deviceId: address.deviceId,
      taskId: address.taskId,
    }),
    [address.deviceId, address.taskId]
  )
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeRuntimeConversation(stableAddress, listener, { retainWhileSubscribed: false }),
    [stableAddress]
  )
  const getSnapshot = useCallback(() => {
    if (getRuntimeConversationQueuePaused(stableAddress) && !(queued && running)) return 'paused'
    return running && isRuntimeTaskRateLimitWaiting(stableAddress) ? 'rate-limit' : null
  }, [stableAddress, running, queued])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

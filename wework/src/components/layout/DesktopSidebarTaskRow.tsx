import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import { connectionEventSubscriptions } from '@/lib/runtime-connection-events'
import { preferredEventSubscription } from '@/lib/sidebar-event-state'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  dismissPendingRuntimeTaskArchiveNotice,
  getRuntimeTaskArchiveState,
  schedulePendingRuntimeTaskArchive,
  setRuntimeTaskArchiveConfirmationActive,
  setRuntimeTaskArchiveInFlight,
  subscribePendingRuntimeTaskArchive,
  undoPendingRuntimeTaskArchive,
} from './pendingRuntimeTaskArchives'
import { SidebarConnectionEventStatus } from './SidebarConnectionEventStatus'

import { SteppedDotSpinner } from '@/components/common/SteppedDotSpinner'
import { TextInputDialog } from '@/components/common/TextInputDialog'
import {
  Archive,
  ArrowDown,
  ArrowUp,
  CirclePause,
  Columns2,
  Edit3,
  FolderOpen,
  Hourglass,
  Laptop,
  List,
  MessageCircle,
  MessageCircleOff,
  MessageCircleQuestionMark,
  Pin,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { RuntimeTaskContextMenu } from './RuntimeTaskContextMenu'

import { Tooltip } from '@/components/ui/tooltip'

import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'

import {
  getRuntimeConversationQueuePaused,
  subscribeRuntimeConversation,
} from '@/features/workbench/runtimeConversationCache'
import {
  getRuntimeTaskLifecycleKey,
  useRuntimeTaskLifecycleSelection,
  useRuntimeTaskLifecycleStore,
  type RuntimeTaskLifecycleSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'
import { useRuntimeTaskRateLimitWait } from '@/features/workbench/useRuntimeTaskRateLimitWait'
import { WorkbenchQueueActionsContext } from '@/features/workbench/workbenchContexts'
import { getRuntimeTaskThreadId } from '@/features/workbench/workbenchRuntimeHelpers'

import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'

import { useTranslation } from '@/hooks/useTranslation'

import { cn } from '@/lib/utils'
import { SidebarTaskTitle } from './SidebarTaskTitle'

import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeIMNotificationSettingsResponse,
  RuntimeTaskAddress,
  RuntimeTaskPinRequest,
  RuntimeTaskSummary,
} from '@/types/api'

import type {
  ArchiveRuntimeTaskOptions,
  ArchiveRuntimeTaskResult,
} from '@/features/workbench/workbenchContextTypes'

import { SidebarHoverCard } from './SidebarHoverCard'

import { TaskSidebarHoverCardContent } from './TaskSidebarHoverCardContent'

import {
  getRuntimeTaskAddress,
  getRuntimeTaskTime,
  getRuntimeTaskWorkspaceTitle,
  isRuntimeTaskQueued,
  isRuntimeWorktreeTask,
  shortenSidebarHomePath,
} from './runtimeTaskSidebarHelpers'

import { formatRelativeSidebarTime } from './runtimeSidebarTime'

import {
  getRuntimeTaskBranch,
  getRuntimeTaskRepositoryLabel,
  getRuntimeWorkspaceDeviceColor,
  getSidebarDeviceState,
  hasRuntimeTaskBranchWarning,
  isRuntimeTaskNotificationSubscribed,
} from './desktopSidebarHelpers'
import type { ProjectCreateMenuPosition, RuntimeTaskPriorityReason } from './desktopSidebarTypes'
import { ArchiveConversationsConfirmDialog } from './DesktopSidebarWidgets'
import type { WorkbenchSplitGroupMembership } from './workbenchSplitGroups'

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

export const RuntimeTaskRow = memo(function RuntimeTaskRow({
  nowMs,
  workspace,
  devices,
  task,
  projectName,
  selected,
  unread,
  marked: controlledMarked,
  indentClassName = 'pl-12',
  imNotificationSettings,
  showDeviceMarker,
  stateDeviceId,
  onOpenRuntimeTask,
  onMarkRuntimeTaskRead,
  onSetRuntimeTaskPinned,
  onRenameRuntimeTask,
  onArchiveRuntimeTask,
  onToggleRuntimeTaskNotification,
  priorityReason,
  priorityLayout = false,
  statusInIndent = false,
  splitGroup,
  leadingAccessory,
  trailingAccessory,
  onAfterOpen,
  delegatedChild = false,
  delegatedParentTaskId,
}: {
  nowMs?: number
  workspace: RuntimeDeviceWorkspace
  devices: DeviceInfo[]
  task: RuntimeTaskSummary
  projectName?: string | null
  selected: boolean
  unread?: boolean
  marked?: boolean
  indentClassName?: string
  imNotificationSettings?: RuntimeIMNotificationSettingsResponse | null
  showDeviceMarker: boolean
  stateDeviceId?: string | null
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void> | void
  onMarkRuntimeTaskRead?: (address: RuntimeTaskAddress) => void
  onSetRuntimeTaskPinned?: (data: RuntimeTaskPinRequest) => Promise<void>
  onRenameRuntimeTask?: (address: RuntimeTaskAddress, title: string) => Promise<void> | void
  onArchiveRuntimeTask?: (
    address: RuntimeTaskAddress,
    options?: ArchiveRuntimeTaskOptions
  ) => Promise<ArchiveRuntimeTaskResult | void> | ArchiveRuntimeTaskResult | void
  onToggleRuntimeTaskNotification?: (
    address: RuntimeTaskAddress,
    subscribed: boolean
  ) => Promise<void> | void
  priorityReason?: RuntimeTaskPriorityReason
  priorityLayout?: boolean
  statusInIndent?: boolean
  splitGroup?: WorkbenchSplitGroupMembership
  leadingAccessory?: ReactNode
  trailingAccessory?: ReactNode
  onAfterOpen?: () => void
  delegatedChild?: boolean
  delegatedParentTaskId?: string
}) {
  const { t } = useTranslation('common')
  const experimentalFeaturesEnabled = useExperimentalFeaturesEnabled()
  const [optimisticMarked, setOptimisticMarked] = useState<{
    base: boolean
    value: boolean
  } | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [forceStarting, setForceStarting] = useState(false)
  const [queueReordering, setQueueReordering] = useState(false)
  const [movePending, setMovePending] = useState(false)
  const movePendingRef = useRef(false)
  const workbench = useContext(WorkbenchQueueActionsContext)
  const [taskMenuPosition, setTaskMenuPosition] = useState<ProjectCreateMenuPosition | null>(null)
  const worktreeTask = isRuntimeWorktreeTask(task)
  const workspaceTitle = getRuntimeTaskWorkspaceTitle(workspace)
  const projectLabel = projectName?.trim() || t('workbench.task')
  const repositoryLabel = getRuntimeTaskRepositoryLabel(workspace, task)
  const branchLabel = getRuntimeTaskBranch(task)
  const taskWorkspacePath = task.workspacePath || workspace.workspacePath
  const taskDevice = getSidebarDeviceState(workspace.deviceId, devices)?.device
  const hostLabel =
    taskDevice?.device_type === 'local'
      ? t('todo.workflow_execution_local_device', '本机')
      : taskDevice?.name?.trim() || workspace.deviceName?.trim() || null
  const hostId =
    workspace.remoteHostId?.trim() || taskDevice?.device_id?.trim() || workspace.deviceId.trim()
  const deviceColor = getRuntimeWorkspaceDeviceColor(workspace)
  const disabled = !workspace.available || !onOpenRuntimeTask
  const splitGroupLabel = splitGroup
    ? t('workbench.split_group_badge', '分屏 {{number}}', {
        number: splitGroup.displayNumber,
      })
    : null
  const taskAddress = useMemo(() => getRuntimeTaskAddress(workspace, task), [workspace, task])
  const lifecycleOwner = useRuntimeTaskLifecycleStore()
  const archiveKey = `${lifecycleOwner.notificationScope}:${getRuntimeTaskLifecycleKey(taskAddress)}`
  const runArchive = useCallback(
    async (options?: ArchiveRuntimeTaskOptions) => {
      setRuntimeTaskArchiveInFlight(archiveKey, true)
      try {
        const result = await Promise.resolve(
          options
            ? onArchiveRuntimeTask?.(taskAddress, options)
            : onArchiveRuntimeTask?.(taskAddress)
        )
        if (result?.status === 'dirty_worktree') {
          setRuntimeTaskArchiveConfirmationActive(archiveKey, true)
        } else {
          setRuntimeTaskArchiveConfirmationActive(archiveKey, false)
        }
      } finally {
        setRuntimeTaskArchiveInFlight(archiveKey, false)
      }
    },
    [archiveKey, onArchiveRuntimeTask, taskAddress]
  )

  const subscribeArchive = useCallback(
    (listener: () => void) => subscribePendingRuntimeTaskArchive(archiveKey, listener, runArchive),
    [archiveKey, runArchive]
  )
  const getArchiveSnapshot = useCallback(() => getRuntimeTaskArchiveState(archiveKey), [archiveKey])
  const {
    pending: pendingArchive,
    confirmationActive: forceArchiveConfirmOpen,
    inFlight: archiving,
  } = useSyncExternalStore(subscribeArchive, getArchiveSnapshot, getArchiveSnapshot)
  const archivePending = pendingArchive !== null
  const archiveNoticeOpen = pendingArchive?.noticeOpen === true
  const archiveDisabled =
    !workspace.available || !onArchiveRuntimeTask || archiving || archivePending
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
  const rateLimitWaiting = useRuntimeTaskRateLimitWait(taskAddress)
  const queuePaused = useRuntimeTaskQueuePaused(taskAddress)
  const queued = isRuntimeTaskQueued(task)
  const showQueuePausedStatus = queuePaused && !(queued && running)
  const showQueuedStatus = queued && !running
  const showWaitingStatus =
    !showQueuedStatus && !showQueuePausedStatus && (waiting || priorityReason === 'waiting')
  const queuePosition =
    queued && Number.isInteger(task.queuePosition) && Number(task.queuePosition) > 0
      ? Number(task.queuePosition)
      : null
  const threadId = getRuntimeTaskThreadId(task)
  const notificationsSubscribed = isRuntimeTaskNotificationSubscribed(
    imNotificationSettings,
    taskAddress
  )
  const persistedMarked = controlledMarked ?? task.pinned ?? false
  const marked =
    optimisticMarked?.base === persistedMarked ? optimisticMarked.value : persistedMarked
  const notificationsDisabled = !workspace.available || !onToggleRuntimeTaskNotification
  const handleOpen = () => {
    if (disabled) return
    onMarkRuntimeTaskRead?.(taskAddress)
    void onOpenRuntimeTask?.(taskAddress)
    onAfterOpen?.()
  }
  const toggleTaskPinned = async () => {
    if (!workspace.available || !threadId || !onSetRuntimeTaskPinned) return
    const nextMarked = !marked
    setOptimisticMarked({ base: persistedMarked, value: nextMarked })
    try {
      await onSetRuntimeTaskPinned({
        deviceId: stateDeviceId || workspace.deviceId,
        threadId,
        pinned: nextMarked,
      })
    } catch {
      setOptimisticMarked(null)
    }
  }
  const handleToggleMark = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.currentTarget.blur()
    void toggleTaskPinned()
  }
  const scheduleArchive = () => {
    if (archiveDisabled) return
    schedulePendingRuntimeTaskArchive(archiveKey, () => runArchive())
  }
  const handleArchive = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.currentTarget.blur()
    scheduleArchive()
  }
  const handleUndoArchive = () => {
    undoPendingRuntimeTaskArchive(archiveKey)
  }
  const handleDismissArchiveNotice = () => {
    dismissPendingRuntimeTaskArchiveNotice(archiveKey)
  }
  const handleCloseForceArchiveConfirm = () => {
    if (!archiving) {
      setRuntimeTaskArchiveConfirmationActive(archiveKey, false)
    }
  }
  const handleConfirmForceArchive = async () => {
    await runArchive({ force: true })
    setRuntimeTaskArchiveConfirmationActive(archiveKey, false)
  }
  const handleToggleNotification = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.currentTarget.blur()
    if (notificationsDisabled) return
    void onToggleRuntimeTaskNotification?.(taskAddress, notificationsSubscribed)
  }
  const forceStartTask = async () => {
    if (!queued || !workbench || forceStarting) return
    setForceStarting(true)
    try {
      await workbench.forceStartRuntimeTask(taskAddress)
    } catch (forceStartError) {
      console.error('[Wework] Failed to force start queued runtime task', forceStartError)
      workbench.setWorkbenchError(t('workbench.runtime_task_force_start_failed'))
    } finally {
      setForceStarting(false)
    }
  }
  const reorderQueuedTask = async (nextPosition: number) => {
    if (!queued || !workbench || queueReordering) return
    setQueueReordering(true)
    try {
      await workbench.reorderQueuedRuntimeTask({
        ...taskAddress,
        queuePosition: Math.max(1, nextPosition),
      })
    } catch (queueReorderError) {
      console.error('[Wework] Failed to reorder queued runtime task', queueReorderError)
      workbench.setWorkbenchError(t('workbench.runtime_task_queue_reorder_failed'))
    } finally {
      setQueueReordering(false)
    }
  }
  const notificationActionLabel = notificationsSubscribed
    ? t('workbench.unsubscribe_runtime_task_notifications', '取消任务通知')
    : t('workbench.subscribe_runtime_task_notifications', '订阅任务通知')
  const NotificationIcon = notificationsSubscribed ? MessageCircle : MessageCircleOff
  const renderNotificationButton = (testId: string, iconTestId: string) => (
    <Tooltip label={notificationActionLabel} testId={`${testId}-tooltip`}>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={testId}
        disabled={notificationsDisabled}
        aria-pressed={notificationsSubscribed}
        onClick={handleToggleNotification}
        className={cn(
          'flex h-5 w-5 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))] hover:text-[rgb(var(--color-sidebar-text-primary))] disabled:cursor-not-allowed disabled:opacity-45',
          notificationsSubscribed && 'text-primary'
        )}
        aria-label={notificationActionLabel}
      >
        <NotificationIcon
          data-testid={iconTestId}
          className={cn('h-[15px] w-[15px]', notificationsSubscribed && 'fill-current')}
        />
      </ControlButton>
    </Tooltip>
  )

  return (
    <>
      <SidebarHoverCard
        testId={`runtime-local-task-hover-card-${task.taskId}`}
        interactive
        content={
          <TaskSidebarHoverCardContent
            taskId={task.taskId}
            title={task.title}
            projectLabel={projectLabel}
            repositoryLabel={repositoryLabel}
            branchLabel={branchLabel}
            workspacePath={taskWorkspacePath ? shortenSidebarHomePath(taskWorkspacePath) : null}
            hostLabel={hostLabel}
            hostId={hostId && hostId !== hostLabel ? hostId : null}
            updatedLabel={task.updatedAt ? formatRelativeSidebarTime(task.updatedAt, nowMs) : null}
            branchWarning={hasRuntimeTaskBranchWarning(task)}
            worktree={worktreeTask}
          />
        }
      >
        <div
          data-testid={`runtime-local-task-row-${task.taskId}`}
          data-sidebar-task-row
          data-marked={marked ? 'true' : undefined}
          data-delegated-child={delegatedChild ? 'true' : undefined}
          data-delegated-parent-task-id={delegatedParentTaskId}
          aria-disabled={disabled}
          aria-label={
            worktreeTask ? `${task.title} · ${t('workbench.git_worktree_session')}` : undefined
          }
          aria-current={
            splitGroup?.active
              ? splitGroup.focused
                ? 'page'
                : undefined
              : selected
                ? 'page'
                : undefined
          }
          onClick={event => {
            if (event.detail > 1 || !event.currentTarget.contains(event.target as Node)) return
            if ((event.target as Element).closest('button, a, input, [role="button"]')) return
            handleOpen()
          }}
          onContextMenu={event => {
            event.preventDefault()
            event.stopPropagation()
            setTaskMenuPosition({ left: event.clientX, top: event.clientY })
          }}
          onDoubleClick={event => {
            const interactive = (event.target as Element).closest(
              'button, a, input, [role="button"]'
            )
            if (interactive && !interactive.hasAttribute('data-sidebar-task-open')) return
            event.stopPropagation()
            if (!disabled && onRenameRuntimeTask) {
              setRenameOpen(true)
            }
          }}
          className={cn(
            'runtime-task-row relative flex min-w-0 items-center rounded-[10px] pr-2 leading-5',
            delegatedChild ? 'text-sm' : 'text-base',
            priorityLayout ? 'min-h-[48px] py-1.5' : 'h-[30px]',
            indentClassName,
            disabled ? 'cursor-not-allowed opacity-55' : 'cursor-default',
            selected
              ? 'bg-[rgb(var(--color-sidebar-active))] text-text-primary'
              : delegatedChild
                ? 'text-[rgb(var(--color-sidebar-text-secondary))] hover:bg-[rgb(var(--color-sidebar-hover))] hover:text-[rgb(var(--color-sidebar-text-primary))]'
                : 'text-[rgb(var(--color-sidebar-text-primary))] hover:bg-[rgb(var(--color-sidebar-hover))]',
            splitGroup?.focused && 'shadow-[inset_2px_0_0_hsl(var(--primary))]',
            (archivePending || archiving) && 'hidden'
          )}
        >
          {leadingAccessory}
          <DshContributionSlotSurface
            attachedClassName="contents"
            props={{
              priorityLayout,
              statusInIndent: leadingAccessory || delegatedChild ? false : statusInIndent,
              task,
              workspace,
            }}
            slot={WEWORK_DSH_SLOTS.taskStatus}
          />
          <ControlButton
            variant="unstyled"
            type="button"
            data-sidebar-task-open=""
            data-sidebar-shortcut-task={(!disabled && !archivePending && !archiving) || undefined}
            data-testid={`runtime-local-task-open-${task.taskId}`}
            disabled={disabled}
            onClick={event => {
              event.stopPropagation()
              if (event.detail <= 1) handleOpen()
            }}
            className="flex h-full min-h-0 min-w-0 flex-1 items-center rounded-lg bg-transparent p-0 text-left text-inherit disabled:opacity-100"
          >
            {priorityLayout ? (
              <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                <SidebarTaskTitle
                  text={task.title}
                  testId={`runtime-local-task-title-${task.taskId}`}
                  textTestId={`runtime-local-task-drag-activator-${task.taskId}`}
                  shimmerTestId={`runtime-local-task-title-shimmer-${task.taskId}`}
                  className="flex-none"
                />
                <span
                  data-testid={`runtime-local-task-source-${task.taskId}`}
                  className="flex min-w-0 items-center gap-1 text-sm leading-[18px] text-[rgb(var(--color-sidebar-text-muted))]"
                >
                  {projectName ? (
                    <FolderOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <Laptop className="h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                  <span className="truncate">
                    {projectName || t('workbench.app_wework', 'Wework')}
                  </span>
                </span>
              </span>
            ) : (
              <SidebarTaskTitle
                text={task.title}
                testId={`runtime-local-task-title-${task.taskId}`}
                textTestId={`runtime-local-task-drag-activator-${task.taskId}`}
                shimmerTestId={`runtime-local-task-title-shimmer-${task.taskId}`}
              />
            )}
          </ControlButton>
          {splitGroup && splitGroupLabel ? (
            <Tooltip label={splitGroupLabel}>
              <span
                data-testid={`runtime-local-task-split-group-${task.taskId}`}
                data-split-group={splitGroup.groupId}
                data-split-group-active={splitGroup.active ? 'true' : undefined}
                aria-label={splitGroupLabel}
                className="runtime-task-row-metadata ml-1 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-md bg-[rgb(var(--color-sidebar-hover))] px-1.5 text-xs font-medium leading-none text-[rgb(var(--color-sidebar-text-secondary))]"
              >
                <Columns2 className="h-3 w-3" aria-hidden="true" />
                <span>{splitGroup.displayNumber}</span>
              </span>
            </Tooltip>
          ) : null}
          <span
            data-testid={`runtime-local-task-trailing-${task.taskId}`}
            className={cn(
              'relative ml-1 flex min-w-[30px] shrink-0 items-center justify-end',
              priorityLayout ? 'self-stretch' : 'h-[30px]'
            )}
          >
            <span
              data-testid={`runtime-local-task-time-${task.taskId}`}
              className="runtime-task-row-metadata flex items-center gap-1 text-xs text-[rgb(var(--color-sidebar-text-muted))]"
            >
              {trailingAccessory}
              {experimentalFeaturesEnabled &&
                notificationsSubscribed &&
                renderNotificationButton(
                  `runtime-local-task-notify-${task.taskId}`,
                  `runtime-local-task-notify-icon-${task.taskId}`
                )}
              <span className="flex h-[30px] w-[30px] items-center justify-center">
                {showQueuedStatus ? (
                  <Tooltip
                    label={
                      queuePosition
                        ? `${t('workbench.runtime_task_queued')} · ${t(
                            'workbench.runtime_task_queue_position',
                            'Position {{position}}',
                            { position: queuePosition }
                          )}`
                        : t('workbench.runtime_task_queued')
                    }
                  >
                    <span
                      data-testid={`runtime-local-task-queued-${task.taskId}`}
                      role="status"
                      aria-label={
                        queuePosition
                          ? `${t('workbench.runtime_task_queued')} · ${t(
                              'workbench.runtime_task_queue_position',
                              'Position {{position}}',
                              { position: queuePosition }
                            )}`
                          : t('workbench.runtime_task_queued')
                      }
                      className="flex h-[30px] min-w-[30px] items-center justify-center gap-0.5"
                    >
                      <List
                        className="h-4 w-4 text-[rgb(var(--color-sidebar-text-muted))]"
                        aria-hidden="true"
                      />
                      {queuePosition ? (
                        <span
                          data-testid={`runtime-local-task-queue-position-${task.taskId}`}
                          className="text-xs tabular-nums text-[rgb(var(--color-sidebar-text-muted))]"
                        >
                          {queuePosition}
                        </span>
                      ) : null}
                    </span>
                  </Tooltip>
                ) : showQueuePausedStatus ? (
                  <Tooltip label={t('workbench.runtime_task_queue_paused')}>
                    <span
                      data-testid={`runtime-local-task-queue-paused-${task.taskId}`}
                      role="status"
                      aria-label={t('workbench.runtime_task_queue_paused')}
                      className="flex h-[30px] w-[30px] items-center justify-center"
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
                  <SidebarConnectionEventStatus
                    subscription={eventSubscription}
                    taskId={task.taskId}
                  />
                ) : running && rateLimitWaiting ? (
                  <Tooltip label={t('workbench.runtime_task_rate_limit_wait')}>
                    <span
                      data-testid={`runtime-local-task-rate-limit-wait-${task.taskId}`}
                      role="status"
                      aria-label={t('workbench.runtime_task_rate_limit_wait')}
                      className="flex h-[30px] w-[30px] items-center justify-center"
                    >
                      <Hourglass
                        className="h-4 w-4 text-[rgb(var(--color-sidebar-text-muted))]"
                        aria-hidden="true"
                      />
                    </span>
                  </Tooltip>
                ) : running ? (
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
                      className="flex h-[30px] w-[30px] items-center justify-center"
                    >
                      <span
                        data-testid={
                          hasActiveGoal ? `runtime-local-task-goal-dot-${task.taskId}` : undefined
                        }
                        className="relative inline-flex h-4 w-4 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))]"
                        aria-hidden="true"
                      >
                        <SteppedDotSpinner
                          className="h-full w-full"
                          goalCenterTestId={
                            hasActiveGoal
                              ? `runtime-local-task-goal-center-${task.taskId}`
                              : undefined
                          }
                        />
                      </span>
                    </span>
                  </Tooltip>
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
              {showDeviceMarker && (
                <Tooltip label={workspaceTitle ?? ''}>
                  <span
                    data-testid={`runtime-local-task-device-marker-${task.taskId}`}
                    aria-label={workspaceTitle}
                    className="h-3.5 w-0.5 shrink-0 rounded-full"
                    style={{ backgroundColor: deviceColor }}
                  />
                </Tooltip>
              )}
            </span>
            <span
              data-testid={`runtime-local-task-hover-actions-${task.taskId}`}
              data-sidebar-title-actions
              className={cn(
                'pointer-events-none absolute right-0 top-1/2 z-[70] flex -translate-y-1/2 items-center justify-end gap-1 opacity-0 transition-opacity',
                queued ? 'w-[96px]' : 'w-[72px]'
              )}
            >
              {experimentalFeaturesEnabled &&
                renderNotificationButton(
                  notificationsSubscribed
                    ? `runtime-local-task-notify-hover-${task.taskId}`
                    : `runtime-local-task-notify-${task.taskId}`,
                  notificationsSubscribed
                    ? `runtime-local-task-notify-hover-icon-${task.taskId}`
                    : `runtime-local-task-notify-icon-${task.taskId}`
                )}
              {queued ? (
                <>
                  <Tooltip
                    label={t('workbench.runtime_task_queue_move_up')}
                    testId={`runtime-local-task-queue-up-${task.taskId}-tooltip`}
                  >
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid={`runtime-local-task-queue-up-${task.taskId}`}
                      onClick={event => {
                        event.stopPropagation()
                        void reorderQueuedTask((queuePosition ?? 1) - 1)
                      }}
                      disabled={
                        !workspace.available ||
                        !workbench ||
                        queueReordering ||
                        queuePosition === null ||
                        queuePosition <= 1
                      }
                      className="flex h-5 w-5 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))] hover:text-[rgb(var(--color-sidebar-text-primary))] disabled:cursor-not-allowed disabled:opacity-45"
                      aria-label={t('workbench.runtime_task_queue_move_up')}
                    >
                      <ArrowUp className="h-[15px] w-[15px]" />
                    </ControlButton>
                  </Tooltip>
                  <Tooltip
                    label={t('workbench.runtime_task_queue_move_down')}
                    testId={`runtime-local-task-queue-down-${task.taskId}-tooltip`}
                  >
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid={`runtime-local-task-queue-down-${task.taskId}`}
                      onClick={event => {
                        event.stopPropagation()
                        void reorderQueuedTask((queuePosition ?? 1) + 1)
                      }}
                      disabled={
                        !workspace.available ||
                        !workbench ||
                        queueReordering ||
                        queuePosition === null
                      }
                      className="flex h-5 w-5 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))] hover:text-[rgb(var(--color-sidebar-text-primary))] disabled:cursor-not-allowed disabled:opacity-45"
                      aria-label={t('workbench.runtime_task_queue_move_down')}
                    >
                      <ArrowDown className="h-[15px] w-[15px]" />
                    </ControlButton>
                  </Tooltip>
                  <Tooltip
                    label={t('workbench.runtime_task_force_start')}
                    testId={`runtime-local-task-force-start-${task.taskId}-tooltip`}
                  >
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid={`runtime-local-task-force-start-${task.taskId}`}
                      onClick={event => {
                        event.stopPropagation()
                        void forceStartTask()
                      }}
                      disabled={!workspace.available || !workbench || forceStarting}
                      className="flex h-5 w-5 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))] hover:text-[rgb(var(--color-sidebar-text-primary))] disabled:cursor-not-allowed disabled:opacity-45"
                      aria-label={t('workbench.runtime_task_force_start')}
                    >
                      {forceStarting ? (
                        <RotateCw className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-[15px] w-[15px]" />
                      )}
                    </ControlButton>
                  </Tooltip>
                </>
              ) : (
                <Tooltip
                  label={
                    marked ? t('workbench.unmark_runtime_task') : t('workbench.mark_runtime_task')
                  }
                  testId={`runtime-local-task-mark-${task.taskId}-tooltip`}
                >
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`runtime-local-task-mark-${task.taskId}`}
                    onClick={handleToggleMark}
                    disabled={!workspace.available || !threadId || !onSetRuntimeTaskPinned}
                    className={cn(
                      'flex h-5 w-5 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))] hover:text-[rgb(var(--color-sidebar-text-primary))]',
                      marked && 'text-[rgb(var(--color-sidebar-marked-accent))]'
                    )}
                    aria-label={
                      marked ? t('workbench.unmark_runtime_task') : t('workbench.mark_runtime_task')
                    }
                  >
                    <Pin
                      data-testid={`runtime-local-task-pin-icon-${task.taskId}`}
                      className={cn('h-[15px] w-[15px]', marked && 'fill-current')}
                    />
                  </ControlButton>
                </Tooltip>
              )}
              <Tooltip
                label={t('workbench.archive_runtime_task', '归档')}
                testId={`runtime-local-task-archive-${task.taskId}-tooltip`}
              >
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`runtime-local-task-archive-${task.taskId}`}
                  disabled={archiveDisabled}
                  onClick={handleArchive}
                  className="flex h-5 w-5 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))] hover:text-[rgb(var(--color-sidebar-text-primary))] disabled:cursor-not-allowed disabled:opacity-45"
                  aria-label={t('workbench.archive_runtime_task', '归档')}
                >
                  {archiving ? (
                    <RotateCw className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Archive
                      data-testid={`runtime-local-task-archive-icon-${task.taskId}`}
                      className="h-[15px] w-[15px]"
                    />
                  )}
                </ControlButton>
              </Tooltip>
            </span>
          </span>
        </div>
      </SidebarHoverCard>
      {taskMenuPosition && (
        <RuntimeTaskContextMenu
          workspace={workspace}
          task={task}
          address={taskAddress}
          threadId={threadId}
          stateDeviceId={stateDeviceId}
          position={taskMenuPosition}
          onClose={() => setTaskMenuPosition(null)}
          movePending={movePending}
          setMovePending={setMovePending}
          movePendingRef={movePendingRef}
          beforeProject={[
            ...(queued
              ? [
                  {
                    label: t('workbench.runtime_task_force_start'),
                    icon: Sparkles,
                    testId: `runtime-local-task-menu-force-start-${task.taskId}`,
                    disabled: !workspace.available || !workbench || forceStarting,
                    onSelect: forceStartTask,
                  },
                  {
                    label: t('workbench.runtime_task_queue_move_first'),
                    icon: ArrowUp,
                    testId: `runtime-local-task-menu-queue-first-${task.taskId}`,
                    disabled:
                      !workspace.available ||
                      !workbench ||
                      queueReordering ||
                      queuePosition === null ||
                      queuePosition <= 1,
                    onSelect: () => reorderQueuedTask(1),
                  },
                  {
                    label: t('workbench.runtime_task_queue_move_up'),
                    icon: ArrowUp,
                    testId: `runtime-local-task-menu-queue-up-${task.taskId}`,
                    disabled:
                      !workspace.available ||
                      !workbench ||
                      queueReordering ||
                      queuePosition === null ||
                      queuePosition <= 1,
                    onSelect: () => reorderQueuedTask((queuePosition ?? 1) - 1),
                  },
                  {
                    label: t('workbench.runtime_task_queue_move_down'),
                    icon: ArrowDown,
                    testId: `runtime-local-task-menu-queue-down-${task.taskId}`,
                    disabled:
                      !workspace.available ||
                      !workbench ||
                      queueReordering ||
                      queuePosition === null,
                    onSelect: () => reorderQueuedTask((queuePosition ?? 1) + 1),
                  },
                ]
              : []),
            {
              label: marked ? t('workbench.unmark_runtime_task') : t('workbench.mark_runtime_task'),
              icon: Pin,
              testId: `runtime-local-task-menu-pin-${task.taskId}`,
              disabled: !workspace.available || !threadId || !onSetRuntimeTaskPinned,
              onSelect: toggleTaskPinned,
            },
            {
              label: t('workbench.rename_chat', '重命名任务'),
              icon: Edit3,
              testId: `runtime-local-task-menu-rename-${task.taskId}`,
              disabled: !workspace.available || !onRenameRuntimeTask,
              onSelect: () => setRenameOpen(true),
            },
          ]}
          afterExtensions={[
            ...(experimentalFeaturesEnabled
              ? [
                  {
                    label: notificationActionLabel,
                    icon: NotificationIcon,
                    testId: `runtime-local-task-menu-notify-${task.taskId}`,
                    disabled: notificationsDisabled,
                    onSelect: () =>
                      onToggleRuntimeTaskNotification?.(taskAddress, notificationsSubscribed),
                  },
                ]
              : []),
            {
              label: t('workbench.archive_runtime_task', '归档'),
              icon: Archive,
              testId: `runtime-local-task-menu-archive-${task.taskId}`,
              disabled: archiveDisabled,
              onSelect: scheduleArchive,
            },
          ]}
        />
      )}
      {renameOpen && (
        <TextInputDialog
          open
          title={t('workbench.rename_chat', '重命名会话')}
          label={t('workbench.chat_name', '会话名称')}
          description={t('workbench.rename_chat_description', '保持简短且易于识别')}
          initialValue={task.title}
          confirmLabel={t('workbench.save', '保存')}
          cancelLabel={t('workbench.cancel', '取消')}
          inputTestId={`rename-runtime-local-task-input-${task.taskId}`}
          confirmTestId={`confirm-rename-runtime-local-task-${task.taskId}`}
          onClose={() => setRenameOpen(false)}
          onSubmit={title => {
            if (workspace.available) return onRenameRuntimeTask?.(taskAddress, title)
          }}
        />
      )}
      {archiveNoticeOpen &&
        createPortal(
          <div
            data-testid={`runtime-local-task-archive-toast-${task.taskId}`}
            role="status"
            aria-live="polite"
            className="electron-titlebar-interactive-region pointer-events-auto fixed left-1/2 top-5 z-[200] flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-popover py-1 pl-3 pr-1 text-sm text-text-primary shadow-lg"
          >
            <Archive className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
            <Tooltip label={task.title} onlyWhenTruncated>
              <span className="min-w-0 max-w-sm truncate">
                {t('workbench.archive_runtime_task_pending', { title: task.title })}
              </span>
            </Tooltip>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`runtime-local-task-archive-undo-${task.taskId}`}
              onClick={handleUndoArchive}
              className="h-11 shrink-0 rounded-lg border border-border px-2 font-medium hover:bg-muted keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus dark:bg-text-primary dark:text-background dark:hover:bg-text-primary/90 md:h-7"
            >
              {t('workbench.archive_runtime_task_undo', '撤销')}
            </ControlButton>
            <Tooltip
              label={t('workbench.archive_runtime_task_notice_close', '关闭归档提示')}
              testId={`runtime-local-task-archive-toast-close-${task.taskId}-tooltip`}
            >
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`runtime-local-task-archive-toast-close-${task.taskId}`}
                onClick={handleDismissArchiveNotice}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus md:h-7 md:w-7"
                aria-label={t('workbench.archive_runtime_task_notice_close', '关闭归档提示')}
              >
                <X className="h-3.5 w-3.5" />
              </ControlButton>
            </Tooltip>
          </div>,
          document.body
        )}
      {forceArchiveConfirmOpen && (
        <ArchiveConversationsConfirmDialog
          open
          title={t('workbench.archive_runtime_task_dirty_worktree_title')}
          description={t('workbench.archive_runtime_task_dirty_worktree_force_desc')}
          confirmLabel={t('workbench.archive_runtime_task_force_confirm')}
          cancelLabel={t('workbench.cancel')}
          submitting={archiving}
          testId={`runtime-local-task-force-archive-dialog-${task.taskId}`}
          onClose={handleCloseForceArchiveConfirm}
          onConfirm={handleConfirmForceArchive}
        />
      )}
    </>
  )
})

function useRuntimeTaskQueuePaused(address: RuntimeTaskAddress): boolean {
  const stableAddress = useMemo<RuntimeTaskAddress>(
    () => ({
      deviceId: address.deviceId,
      taskId: address.taskId,
    }),
    [address.deviceId, address.taskId]
  )
  const subscribe = useCallback(
    (listener: () => void) => subscribeRuntimeConversation(stableAddress, listener),
    [stableAddress]
  )
  const getSnapshot = useCallback(
    () => getRuntimeConversationQueuePaused(stableAddress),
    [stableAddress]
  )

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

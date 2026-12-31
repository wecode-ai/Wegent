import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import { observeRowProximity } from '@wegent/collaboration/dom-events'
import { SidebarRuntimeTaskStatus } from './SidebarRuntimeTaskStatus'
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
import { SidebarTaskRenameContext } from './sidebarTaskRenameContext'
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Columns2,
  Edit3,
  FolderOpen,
  Laptop,
  type LucideIcon,
  Pin,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react'
import type { MouseEvent, ReactNode } from 'react'
import {
  createContext,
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
  getRuntimeTaskLifecycleKey,
  useRuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { WorkbenchQueueActionsContext } from '@/features/workbench/workbenchContexts'
import { getRuntimeTaskThreadId } from '@/features/workbench/workbenchRuntimeHelpers'

import { buildRuntimeTaskRoute } from '@/lib/navigation'
import {
  pageMenuItems,
  useOpenSidebarPage,
  type PageTarget,
} from '@/features/workspace-tabs/useOpenSidebarPage'

import { useTranslation } from '@/hooks/useTranslation'

import { cn } from '@/lib/utils'
import { SidebarTaskTitle } from './SidebarTaskTitle'

import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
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
  getRuntimeTaskWorkspaceTitle,
  isRuntimeTaskQueued,
  isRuntimeWorktreeTask,
} from './runtimeTaskSidebarHelpers'

import { formatRelativeSidebarTime } from './runtimeSidebarTime'

import {
  getRuntimeTaskBranch,
  getRuntimeTaskRepositoryLabel,
  getRuntimeWorkspaceDeviceColor,
  getSidebarDeviceState,
  hasRuntimeTaskBranchWarning,
} from './desktopSidebarHelpers'
import type { ProjectCreateMenuPosition, RuntimeTaskPriorityReason } from './desktopSidebarTypes'
import { ArchiveConversationsConfirmDialog } from './DesktopSidebarWidgets'
import type { WorkbenchSplitGroupMembership } from './workbenchSplitGroups'

interface TaskActionButtonProps {
  testId: string
  label: string
  icon: LucideIcon
  disabled: boolean
  onSelect: () => void | Promise<void>
  busy?: boolean
  className?: string
  iconClassName?: string
  iconTestId?: string
  blurOnClick?: boolean
}

function TaskActionButton({ onSelect, ...props }: TaskActionButtonProps) {
  // Keep the current command without rebuilding the tooltip and icon on every list refresh.
  const select = useStableEvent(onSelect)
  return <TaskActionControl {...props} onSelect={select} />
}

const TaskActionControl = memo(function TaskActionControl({
  testId,
  label,
  icon: Icon,
  disabled,
  onSelect,
  busy,
  className = 'disabled:cursor-not-allowed disabled:opacity-45',
  iconClassName,
  iconTestId,
  blurOnClick,
}: TaskActionButtonProps) {
  return (
    <Tooltip label={label} testId={`${testId}-tooltip`}>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={testId}
        disabled={disabled}
        aria-label={label}
        className={cn('sidebar-task-action', className)}
        onClick={event => {
          event.stopPropagation()
          if (blurOnClick) event.currentTarget.blur()
          void onSelect()
        }}
      >
        {busy ? (
          <RotateCw className="size-4 animate-spin" />
        ) : (
          <Icon data-testid={iconTestId} className={cn('size-4', iconClassName)} />
        )}
      </ControlButton>
    </Tooltip>
  )
})

interface RuntimeTaskRowProps {
  deferDetails?: boolean
  nowMs?: number
  workspace: RuntimeDeviceWorkspace
  devices: DeviceInfo[]
  task: RuntimeTaskSummary
  projectName?: string | null
  selected: boolean
  unread?: boolean
  marked?: boolean
  indentClassName?: string
  showDeviceMarker: boolean
  stateDeviceId?: string | null
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void> | void
  onMarkRuntimeTaskRead?: (address: RuntimeTaskAddress) => void
  onSetRuntimeTaskPinned?: (data: RuntimeTaskPinRequest) => Promise<void>
  onArchiveRuntimeTask?: (
    address: RuntimeTaskAddress,
    options?: ArchiveRuntimeTaskOptions
  ) => Promise<ArchiveRuntimeTaskResult | void> | ArchiveRuntimeTaskResult | void
  priorityReason?: RuntimeTaskPriorityReason
  priorityLayout?: boolean
  statusInIndent?: boolean
  splitGroup?: WorkbenchSplitGroupMembership
  leadingAccessory?: ReactNode
  trailingAccessory?: ReactNode
  onAfterOpen?: () => void
  delegatedChild?: boolean
  delegatedParentTaskId?: string
}

// Extensions receive the full, current inventory even when the row itself is unchanged.
const TaskStatusWorkspace = createContext<RuntimeDeviceWorkspace | null>(null)

function TaskStatusSlot(
  props: Pick<RuntimeTaskRowProps, 'task' | 'priorityLayout' | 'statusInIndent'>
) {
  const workspace = useContext(TaskStatusWorkspace)
  return (
    <DshContributionSlotSurface
      attachedClassName="contents"
      props={{ ...props, workspace }}
      slot={WEWORK_DSH_SLOTS.taskStatus}
    />
  )
}

export const RuntimeTaskRow = memo(function RuntimeTaskRow({
  workspace,
  ...props
}: RuntimeTaskRowProps) {
  recordComponentRenderDiagnostic('sidebar-task-row')
  const { deviceId, deviceName, workspacePath, available, remoteHostId, repoUrl } = workspace
  const rowWorkspace = useMemo(
    () => ({ deviceId, deviceName, workspacePath, available, remoteHostId, repoUrl }),
    [deviceId, deviceName, workspacePath, available, remoteHostId, repoUrl]
  )
  return (
    <TaskStatusWorkspace.Provider value={workspace}>
      <RuntimeTaskRowContent {...props} workspace={rowWorkspace} />
    </TaskStatusWorkspace.Provider>
  )
})

type RuntimeTaskRowContentProps = Omit<RuntimeTaskRowProps, 'workspace'> & {
  workspace: Pick<
    RuntimeDeviceWorkspace,
    'deviceId' | 'deviceName' | 'workspacePath' | 'available' | 'remoteHostId' | 'repoUrl'
  >
}

function RuntimeTaskHoverDetails({
  task,
  workspace,
  devices,
  projectName,
  nowMs,
  worktreeTask,
}: Pick<RuntimeTaskRowContentProps, 'task' | 'workspace' | 'devices' | 'projectName' | 'nowMs'> & {
  worktreeTask: boolean
}) {
  const { t } = useTranslation('common')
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

  return (
    <TaskSidebarHoverCardContent
      taskId={task.taskId}
      title={task.title}
      projectLabel={projectName?.trim()}
      repositoryLabel={repositoryLabel}
      branchLabel={branchLabel}
      workspacePath={taskWorkspacePath}
      hostLabel={hostLabel}
      hostId={hostId && hostId !== hostLabel ? hostId : null}
      updatedLabel={task.updatedAt ? formatRelativeSidebarTime(task.updatedAt, nowMs) : null}
      branchWarning={hasRuntimeTaskBranchWarning(task)}
      worktree={worktreeTask}
    />
  )
}

const RuntimeTaskRowContent = memo(function RuntimeTaskRowContent({
  deferDetails = false,
  nowMs,
  workspace,
  devices,
  task,
  projectName,
  selected,
  unread,
  marked: controlledMarked,
  indentClassName = 'pl-12',
  showDeviceMarker,
  stateDeviceId,
  onOpenRuntimeTask,
  onMarkRuntimeTaskRead,
  onSetRuntimeTaskPinned,
  onArchiveRuntimeTask,
  priorityReason,
  priorityLayout = false,
  statusInIndent = false,
  splitGroup,
  leadingAccessory,
  trailingAccessory,
  onAfterOpen,
  delegatedChild = false,
  delegatedParentTaskId,
}: RuntimeTaskRowContentProps) {
  recordComponentRenderDiagnostic('sidebar-task-row-content')
  const { t } = useTranslation('common')
  const [optimisticMarked, setOptimisticMarked] = useState<{
    base: boolean
    value: boolean
  } | null>(null)
  const requestRename = useContext(SidebarTaskRenameContext)
  const [forceStarting, setForceStarting] = useState(false)
  const [queueReordering, setQueueReordering] = useState(false)
  const [movePending, setMovePending] = useState(false)
  const movePendingRef = useRef(false)
  const workbench = useContext(WorkbenchQueueActionsContext)
  const [taskMenuPosition, setTaskMenuPosition] = useState<ProjectCreateMenuPosition | null>(null)
  const [nearViewport, setNearViewport] = useState(false)
  const [rowFocused, setRowFocused] = useState(false)
  const observeRow = useCallback(
    (node: HTMLDivElement) =>
      observeRowProximity(node, node.closest('[data-sidebar-worklists-viewport]'), setNearViewport),
    []
  )
  const showDetails = !deferDetails || nearViewport || selected || rowFocused || !!taskMenuPosition
  const worktreeTask = isRuntimeWorktreeTask(task)
  const workspaceTitle = showDeviceMarker ? getRuntimeTaskWorkspaceTitle(workspace) : undefined
  const deviceColor = showDeviceMarker ? getRuntimeWorkspaceDeviceColor(workspace) : undefined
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
  const queued = isRuntimeTaskQueued(task)
  const queuePosition =
    queued && Number.isInteger(task.queuePosition) && Number(task.queuePosition) > 0
      ? Number(task.queuePosition)
      : null
  const threadId = getRuntimeTaskThreadId(task)
  const persistedMarked = controlledMarked ?? task.pinned ?? false
  const marked =
    optimisticMarked?.base === persistedMarked ? optimisticMarked.value : persistedMarked
  const openSidebarPage = useOpenSidebarPage()
  const page = () => ({
    kind: 'task' as const,
    contentRoute: buildRuntimeTaskRoute(taskAddress),
    title: task.title,
    onWindowError: () => workbench?.setWorkbenchError(t('workbench.conversation_window_failed')),
  })
  const handleOpen = (event: MouseEvent | PageTarget) => {
    if (disabled) return
    if (event !== 'window') onMarkRuntimeTaskRead?.(taskAddress)
    if (openSidebarPage(event, page) || typeof event === 'string') return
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
  const scheduleArchive = () => {
    if (archiveDisabled) return
    schedulePendingRuntimeTaskArchive(archiveKey, () => runArchive())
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
  const renameAction = {
    label: t('workbench.rename_chat'),
    icon: Edit3,
    disabled: !workspace.available || !requestRename,
    onSelect: () => requestRename?.({ address: taskAddress, title: task.title }),
  }
  const pinAction = {
    label: marked ? t('workbench.unmark_runtime_task') : t('workbench.mark_runtime_task'),
    icon: Pin,
    disabled: !workspace.available || !threadId || !onSetRuntimeTaskPinned,
    onSelect: toggleTaskPinned,
  }
  const archiveAction = {
    label: t('workbench.archive_runtime_task', '归档'),
    icon: Archive,
    disabled: archiveDisabled,
    onSelect: scheduleArchive,
  }
  const reorderDisabled =
    !workspace.available || !workbench || queueReordering || queuePosition === null
  const queueActions = queued
    ? {
        up: {
          label: t('workbench.runtime_task_queue_move_up'),
          icon: ArrowUp,
          disabled: reorderDisabled || queuePosition <= 1,
          onSelect: () => reorderQueuedTask((queuePosition ?? 1) - 1),
        },
        down: {
          label: t('workbench.runtime_task_queue_move_down'),
          icon: ArrowDown,
          disabled: reorderDisabled,
          onSelect: () => reorderQueuedTask((queuePosition ?? 1) + 1),
        },
        start: {
          label: t('workbench.runtime_task_force_start'),
          icon: Sparkles,
          disabled: !workspace.available || !workbench || forceStarting,
          onSelect: forceStartTask,
        },
      }
    : null

  return (
    <>
      <SidebarHoverCard
        testId={`runtime-local-task-hover-card-${task.taskId}`}
        interactive
        openOnFocus
        content={
          <RuntimeTaskHoverDetails
            task={task}
            workspace={workspace}
            devices={devices}
            projectName={projectName}
            nowMs={nowMs}
            worktreeTask={worktreeTask}
          />
        }
      >
        <div
          data-testid={`runtime-local-task-row-${task.taskId}`}
          ref={deferDetails ? observeRow : undefined}
          onFocus={deferDetails ? () => setRowFocused(true) : undefined}
          onBlur={
            deferDetails
              ? event => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setRowFocused(false)
                }
              : undefined
          }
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
            handleOpen(event)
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
            handleOpen('window')
          }}
          className={cn(
            'runtime-task-row relative flex min-w-0 items-center rounded-[10px] pr-2 leading-5',
            delegatedChild ? 'text-sm' : 'text-base',
            priorityLayout ? 'min-h-12 py-1' : 'sidebar-row',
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
          {showDetails && (
            <TaskStatusSlot
              priorityLayout={priorityLayout}
              statusInIndent={leadingAccessory || delegatedChild ? false : statusInIndent}
              task={task}
            />
          )}
          <ControlButton
            variant="unstyled"
            type="button"
            data-sidebar-task-open=""
            data-sidebar-shortcut-task={(!disabled && !archivePending && !archiving) || undefined}
            data-testid={`runtime-local-task-open-${task.taskId}`}
            disabled={disabled}
            onClick={event => {
              event.stopPropagation()
              if (event.detail <= 1) handleOpen(event)
            }}
            className="flex h-full min-h-0 min-w-0 flex-1 items-center rounded-lg bg-transparent p-0 text-left text-inherit disabled:opacity-100"
          >
            {!showDetails ? (
              <span
                className="runtime-task-title relative min-w-0 flex-1"
                data-sidebar-drag-activator=""
                data-testid={`runtime-local-task-title-${task.taskId}`}
              >
                <span
                  className="sidebar-task-title-text"
                  data-testid={`runtime-local-task-drag-activator-${task.taskId}`}
                >
                  {task.title}
                </span>
              </span>
            ) : priorityLayout ? (
              <span className="flex min-w-0 flex-1 flex-col justify-center gap-1">
                <SidebarTaskTitle
                  text={task.title}
                  testId={`runtime-local-task-title-${task.taskId}`}
                  textTestId={`runtime-local-task-drag-activator-${task.taskId}`}
                  shimmerTestId={`runtime-local-task-title-shimmer-${task.taskId}`}
                  className="flex-none"
                />
                <span
                  data-testid={`runtime-local-task-source-${task.taskId}`}
                  className="flex min-w-0 items-center gap-1 text-sm leading-4 text-[rgb(var(--color-sidebar-text-muted))]"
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
          {showDetails && (
            <>
              {splitGroup && splitGroupLabel ? (
                <Tooltip label={splitGroupLabel}>
                  <span
                    data-testid={`runtime-local-task-split-group-${task.taskId}`}
                    data-split-group={splitGroup.groupId}
                    data-split-group-active={splitGroup.active ? 'true' : undefined}
                    aria-label={splitGroupLabel}
                    className="runtime-task-row-metadata ml-1 inline-flex h-5 shrink-0 items-center gap-1 rounded-md bg-[rgb(var(--color-sidebar-hover))] px-1 text-xs font-medium leading-none text-[rgb(var(--color-sidebar-text-secondary))]"
                  >
                    <Columns2 className="h-3 w-3" aria-hidden="true" />
                    <span>{splitGroup.displayNumber}</span>
                  </span>
                </Tooltip>
              ) : null}
              <span
                data-testid={`runtime-local-task-trailing-${task.taskId}`}
                className="relative ml-1 flex min-w-8 shrink-0 items-center justify-end self-stretch"
              >
                <span
                  data-testid={`runtime-local-task-time-${task.taskId}`}
                  className="runtime-task-row-metadata flex items-center gap-1 text-xs text-[rgb(var(--color-sidebar-text-muted))]"
                >
                  {trailingAccessory}
                  <SidebarRuntimeTaskStatus
                    taskAddress={taskAddress}
                    task={task}
                    queued={queued}
                    queuePosition={queuePosition}
                    priorityReason={priorityReason}
                    unread={unread}
                    nowMs={nowMs}
                  />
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
                  className="pointer-events-none absolute right-0 top-1/2 z-[70] flex w-max -translate-y-1/2 items-center opacity-0 transition-opacity"
                >
                  <TaskActionButton
                    {...renameAction}
                    testId={`runtime-local-task-rename-${task.taskId}`}
                  />
                  {queueActions ? (
                    <>
                      <TaskActionButton
                        {...queueActions.up}
                        testId={`runtime-local-task-queue-up-${task.taskId}`}
                      />
                      <TaskActionButton
                        {...queueActions.down}
                        testId={`runtime-local-task-queue-down-${task.taskId}`}
                      />
                      <TaskActionButton
                        {...queueActions.start}
                        busy={forceStarting}
                        testId={`runtime-local-task-force-start-${task.taskId}`}
                      />
                    </>
                  ) : (
                    <TaskActionButton
                      {...pinAction}
                      testId={`runtime-local-task-mark-${task.taskId}`}
                      iconTestId={`runtime-local-task-pin-icon-${task.taskId}`}
                      className={marked ? 'text-[rgb(var(--color-sidebar-marked-accent))]' : ''}
                      iconClassName={marked ? 'fill-current' : undefined}
                      blurOnClick
                    />
                  )}
                  <TaskActionButton
                    {...archiveAction}
                    testId={`runtime-local-task-archive-${task.taskId}`}
                    iconTestId={`runtime-local-task-archive-icon-${task.taskId}`}
                    busy={archiving}
                    blurOnClick
                  />
                </span>
              </span>
            </>
          )}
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
            ...pageMenuItems(
              t,
              handleOpen,
              target => `runtime-local-task-menu-open-new-${target}-${task.taskId}`,
              disabled
            ),
            ...(queueActions
              ? [
                  {
                    ...queueActions.start,
                    testId: `runtime-local-task-menu-force-start-${task.taskId}`,
                  },
                  {
                    label: t('workbench.runtime_task_queue_move_first'),
                    icon: ArrowUp,
                    testId: `runtime-local-task-menu-queue-first-${task.taskId}`,
                    disabled: queueActions.up.disabled,
                    onSelect: () => reorderQueuedTask(1),
                  },
                  { ...queueActions.up, testId: `runtime-local-task-menu-queue-up-${task.taskId}` },
                  {
                    ...queueActions.down,
                    testId: `runtime-local-task-menu-queue-down-${task.taskId}`,
                  },
                ]
              : []),
            { ...pinAction, testId: `runtime-local-task-menu-pin-${task.taskId}` },
            { ...renameAction, testId: `runtime-local-task-menu-rename-${task.taskId}` },
          ]}
          afterExtensions={[
            { ...archiveAction, testId: `runtime-local-task-menu-archive-${task.taskId}` },
          ]}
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

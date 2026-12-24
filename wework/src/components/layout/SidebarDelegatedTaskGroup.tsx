import { Tooltip } from '@/components/ui/tooltip'
import { getRuntimeTaskReminderItemKey } from '@/features/workbench/runtimeTaskReminders'
import { useRuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type {
  ArchiveRuntimeTaskOptions,
  ArchiveRuntimeTaskResult,
} from '@/features/workbench/workbenchContextTypes'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type {
  DeviceInfo,
  RuntimeIMNotificationSettingsResponse,
  RuntimeTaskAddress,
  RuntimeTaskPinRequest,
} from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronRight } from 'lucide-react'
import { memo, useCallback, useId, useMemo, useRef, useSyncExternalStore } from 'react'
import { getRuntimeTaskSplitGroup, isRuntimeTaskWaiting } from './desktopSidebarHelpers'
import { RuntimeTaskRow } from './DesktopSidebarTaskRow'
import {
  isRuntimeTaskArchiveHidden,
  isRuntimeTaskArchiveHostActive,
  observePendingRuntimeTaskArchive,
} from './pendingRuntimeTaskArchives'
import type { RuntimeSidebarDelegationGroup } from './runtimeSidebarDelegationTree'
import {
  getRuntimeTaskAddress,
  isRuntimeTaskSelected,
  type RuntimeSidebarTaskItem,
} from './runtimeTaskSidebarHelpers'
import type { WorkbenchSplitGroupMembership } from './workbenchSplitGroups'

type ChildThreadStatus = 'waiting' | 'running' | 'idle'

const CHILD_ROW_HEIGHT = 30
const CHILD_ROW_GAP = 2
const CHILD_ROW_STRIDE = CHILD_ROW_HEIGHT + CHILD_ROW_GAP
const CHILD_LIST_TOP_PADDING = 2
const SVG_WIDTH = 30
const SVG_TRUNK_X = 14
const SVG_BRANCH_END_X = 26
const MAX_RING_SEGMENTS = 6
const FOCUS_COLOR = 'rgb(var(--color-focus))'
const FOCUS_STROKE_SOFT = 'rgb(var(--color-focus) / 0.34)'
const WARNING_COLOR = 'rgb(var(--color-warning, var(--color-sidebar-marked-accent)))'
const WARNING_STROKE_SOFT = 'rgb(var(--color-warning, var(--color-sidebar-marked-accent)) / 0.78)'

const observedFlowElements = new Set<SVGSVGElement>()
const visibleFlowElements = new Set<SVGSVGElement>()
let flowIntersectionObserver: IntersectionObserver | null = null
let flowVisibilityListenerAttached = false

function syncFlowElementState(element: SVGSVGElement) {
  const hidden = typeof document !== 'undefined' && document.hidden
  const active = !hidden && visibleFlowElements.has(element)
  element.dataset.flowActive = active ? 'true' : 'false'
}

function handleFlowDocumentVisibilityChange() {
  for (const element of observedFlowElements) {
    syncFlowElementState(element)
  }
}

function ensureFlowObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null
  if (!flowIntersectionObserver) {
    flowIntersectionObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const element = entry.target as SVGSVGElement
        if (!observedFlowElements.has(element)) continue
        if (entry.isIntersecting) visibleFlowElements.add(element)
        else visibleFlowElements.delete(element)
        syncFlowElementState(element)
      }
    })
  }
  return flowIntersectionObserver
}

function attachFlowVisibility(element: SVGSVGElement | null) {
  if (!element) return
  observedFlowElements.add(element)
  if (!flowVisibilityListenerAttached && typeof document !== 'undefined') {
    flowVisibilityListenerAttached = true
    document.addEventListener('visibilitychange', handleFlowDocumentVisibilityChange)
  }
  const observer = ensureFlowObserver()
  if (observer) {
    visibleFlowElements.add(element)
    syncFlowElementState(element)
    observer.observe(element)
  } else {
    visibleFlowElements.add(element)
    syncFlowElementState(element)
  }
  return () => {
    observer?.unobserve(element)
    delete element.dataset.flowActive
    observedFlowElements.delete(element)
    visibleFlowElements.delete(element)
    if (observedFlowElements.size === 0) {
      flowIntersectionObserver?.disconnect()
      flowIntersectionObserver = null
      if (flowVisibilityListenerAttached && typeof document !== 'undefined') {
        flowVisibilityListenerAttached = false
        document.removeEventListener('visibilitychange', handleFlowDocumentVisibilityChange)
      }
    }
  }
}

function sameArray<T>(previous: readonly T[] | null, next: readonly T[]): boolean {
  if (!previous || previous.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

function useDelegatedChildrenStatuses(
  children: readonly RuntimeSidebarTaskItem[]
): readonly ChildThreadStatus[] {
  const store = useRuntimeTaskLifecycleStore()
  const addresses = useMemo(
    () => children.map(child => getRuntimeTaskAddress(child.workspace, child.task)),
    [children]
  )
  const cachedRef = useRef<readonly ChildThreadStatus[] | null>(null)

  const subscribe = useCallback(
    (listener: () => void) => {
      if (addresses.length === 0) return () => {}
      const unsubscribes = addresses.map(address => store.subscribeTask(address, listener))
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
      }
    },
    [addresses, store]
  )

  const getSnapshot = useCallback((): readonly ChildThreadStatus[] => {
    const lifecycleSnapshot = store.getSnapshot()
    const next: ChildThreadStatus[] = children.map((child, index) => {
      const taskLifecycle = store.selectTask(lifecycleSnapshot, addresses[index]!)
      if (taskLifecycle) {
        if (taskLifecycle.derived.shouldShowSidebarWaiting === true) return 'waiting'
        if (taskLifecycle.derived.shouldShowSidebarRunning === true) return 'running'
        return 'idle'
      }
      if (isRuntimeTaskWaiting(child.task)) return 'waiting'
      if (isRuntimeTaskExecutionRunning(child.task)) return 'running'
      return 'idle'
    })
    if (sameArray(cachedRef.current, next)) {
      return cachedRef.current!
    }
    cachedRef.current = next
    return next
  }, [addresses, children, store])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

interface ArchiveStateMasks {
  hidden: readonly boolean[]
  hostActive: readonly boolean[]
}

function useArchiveStateMasks(
  parent: RuntimeSidebarTaskItem,
  children: readonly RuntimeSidebarTaskItem[]
): ArchiveStateMasks {
  const store = useRuntimeTaskLifecycleStore()
  const archiveKeys = useMemo(
    () => [
      `${store.notificationScope}:${getRuntimeTaskLifecycleKey(
        getRuntimeTaskAddress(parent.workspace, parent.task)
      )}`,
      ...children.map(
        child =>
          `${store.notificationScope}:${getRuntimeTaskLifecycleKey(
            getRuntimeTaskAddress(child.workspace, child.task)
          )}`
      ),
    ],
    [children, parent.task, parent.workspace, store.notificationScope]
  )
  const cachedRef = useRef<ArchiveStateMasks | null>(null)

  const subscribe = useCallback(
    (listener: () => void) => {
      if (archiveKeys.length === 0) return () => {}
      const unsubscribes = archiveKeys.map(key => observePendingRuntimeTaskArchive(key, listener))
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
      }
    },
    [archiveKeys]
  )

  const getSnapshot = useCallback((): ArchiveStateMasks => {
    const hidden = archiveKeys.map(key => isRuntimeTaskArchiveHidden(key))
    const hostActive = archiveKeys.map(key => isRuntimeTaskArchiveHostActive(key))
    if (
      cachedRef.current &&
      sameArray(cachedRef.current.hidden, hidden) &&
      sameArray(cachedRef.current.hostActive, hostActive)
    ) {
      return cachedRef.current
    }
    const next = { hidden, hostActive }
    cachedRef.current = next
    return next
  }, [archiveKeys])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function SegmentedDelegationRing({
  statuses,
  parentTaskId,
}: {
  statuses: readonly ChildThreadStatus[]
  parentTaskId: string
}) {
  const { t } = useTranslation('common')
  const count = statuses.length
  if (count === 0) return null
  const visibleCount = Math.min(count, MAX_RING_SEGMENTS)
  const waitingCount = statuses.filter(status => status === 'waiting').length
  const runningCount = statuses.filter(status => status === 'running').length
  const ringStatuses: ChildThreadStatus[] =
    count <= MAX_RING_SEGMENTS
      ? [...statuses]
      : [
          ...statuses.filter(status => status === 'waiting'),
          ...statuses.filter(status => status === 'running'),
          ...statuses.filter(status => status === 'idle'),
        ].slice(0, visibleCount)

  const radius = 6.5
  const center = 9
  const circumference = 2 * Math.PI * radius
  const gap = visibleCount === 1 ? 0 : 3.2
  const segmentLength = Math.max(2, (circumference - gap * visibleCount) / visibleCount)

  const summaryParts = [t('workbench.delegated_tasks_count', { count })]
  if (waitingCount > 0) {
    summaryParts.push(t('workbench.delegated_tasks_waiting', { count: waitingCount }))
  }
  if (runningCount > 0) {
    summaryParts.push(t('workbench.delegated_tasks_running', { count: runningCount }))
  }
  const summaryLabel = summaryParts.join(' · ')

  return (
    <span
      role="img"
      data-testid={`runtime-task-delegation-summary-${parentTaskId}`}
      aria-label={summaryLabel}
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1 text-xs tabular-nums text-[rgb(var(--color-sidebar-text-secondary))]"
    >
      <svg className="h-4 w-4 shrink-0 -rotate-90" viewBox="0 0 18 18" aria-hidden="true">
        {ringStatuses.map((status, index) => {
          const dashOffset = -(index * (segmentLength + gap))
          const stroke =
            status === 'waiting'
              ? WARNING_COLOR
              : status === 'running'
                ? FOCUS_COLOR
                : 'rgb(var(--color-sidebar-text-primary) / 0.28)'
          return (
            <circle
              key={index}
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={stroke}
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeDasharray={`${segmentLength.toFixed(2)} ${circumference.toFixed(2)}`}
              strokeDashoffset={dashOffset.toFixed(2)}
            />
          )
        })}
        {waitingCount > 0 ? (
          <circle cx={center} cy={center} r={2} fill={WARNING_COLOR} />
        ) : runningCount > 0 ? (
          <circle cx={center} cy={center} r={1.8} fill={FOCUS_COLOR} />
        ) : null}
      </svg>
      <span className="leading-none">{count}</span>
    </span>
  )
}

function LuminousThreadSvg({
  statuses,
  selectedMask,
}: {
  statuses: readonly ChildThreadStatus[]
  selectedMask: readonly boolean[]
}) {
  const count = statuses.length
  if (count === 0) return null

  const svgHeight = CHILD_LIST_TOP_PADDING + count * CHILD_ROW_STRIDE - CHILD_ROW_GAP
  const lastBendY =
    CHILD_LIST_TOP_PADDING + (count - 1) * CHILD_ROW_STRIDE + CHILD_ROW_HEIGHT / 2 - 8
  const runningBranches: Array<{ index: number; pathData: string; y: number }> = []

  const branches = statuses.map((status, index) => {
    const y = CHILD_LIST_TOP_PADDING + index * CHILD_ROW_STRIDE + CHILD_ROW_HEIGHT / 2
    const yStart = index === 0 ? 0 : Math.max(0, y - 16)
    const pathData = `M ${SVG_TRUNK_X} ${yStart} L ${SVG_TRUNK_X} ${y - 8} C ${SVG_TRUNK_X} ${y - 1.5}, ${SVG_TRUNK_X + 2.5} ${y}, ${SVG_BRANCH_END_X} ${y}`
    const isSelected = selectedMask[index] === true
    const isWaiting = status === 'waiting'
    const isRunning = status === 'running'
    if (isRunning) {
      runningBranches.push({ index, pathData, y })
    }

    const baseStroke = isSelected
      ? FOCUS_COLOR
      : isWaiting
        ? WARNING_STROKE_SOFT
        : isRunning
          ? FOCUS_STROKE_SOFT
          : 'rgb(var(--color-sidebar-text-primary) / 0.16)'
    const dotFill = isWaiting
      ? WARNING_COLOR
      : isSelected || isRunning
        ? FOCUS_COLOR
        : 'rgb(var(--color-sidebar-text-primary) / 0.24)'
    const dotRadius = isSelected || isWaiting || isRunning ? 2 : 1.4

    return (
      <g key={index}>
        <path
          d={pathData}
          fill="none"
          stroke={baseStroke}
          strokeWidth={isSelected ? 1.5 : 1.15}
          strokeLinecap="round"
        />
        <circle cx={SVG_BRANCH_END_X} cy={y} r={dotRadius} fill={dotFill} />
      </g>
    )
  })

  return (
    <>
      <svg
        className="pointer-events-none absolute left-0 top-0"
        width={SVG_WIDTH}
        height={svgHeight}
        viewBox={`0 0 ${SVG_WIDTH} ${svgHeight}`}
        aria-hidden="true"
      >
        {count > 1 && lastBendY > 0 ? (
          <line
            x1={SVG_TRUNK_X}
            y1={0}
            x2={SVG_TRUNK_X}
            y2={lastBendY}
            stroke="rgb(var(--color-sidebar-text-primary) / 0.14)"
            strokeWidth={1.15}
            strokeLinecap="round"
          />
        ) : null}
        {branches}
      </svg>
      {runningBranches.length > 0 ? (
        <svg
          ref={attachFlowVisibility}
          className="sidebar-delegation-flow-layer pointer-events-none absolute left-0 top-0"
          width={SVG_WIDTH}
          height={svgHeight}
          viewBox={`0 0 ${SVG_WIDTH} ${svgHeight}`}
          aria-hidden="true"
        >
          {runningBranches.map(({ index, pathData, y }) => (
            <path
              key={`flow-${index}`}
              d={pathData}
              fill="none"
              stroke={FOCUS_COLOR}
              strokeWidth={1.55}
              strokeLinecap="round"
              className="sidebar-delegation-flow-path"
              data-branch-y={y}
            />
          ))}
        </svg>
      ) : null}
    </>
  )
}

export interface SidebarDelegatedTaskGroupProps {
  group: RuntimeSidebarDelegationGroup
  expanded: boolean
  onToggleExpand: (groupKey: string) => void
  onActivateParent: (groupKey: string, wasAlreadySelected: boolean) => void
  onActivateChild: (groupKey: string) => void
  nowMs?: number
  devices: DeviceInfo[]
  projectName?: string | null
  currentRuntimeTask?: RuntimeTaskAddress | null
  splitGroupMemberships: Readonly<Record<string, WorkbenchSplitGroupMembership>>
  unreadTaskKeys: ReadonlySet<string>
  imNotificationSettings?: RuntimeIMNotificationSettingsResponse | null
  showDeviceMarker: boolean
  stateDeviceId?: string | null
  parentIndentClassName: string
  parentFallbackIndentClassName?: string
  childrenIndentOffsetClassName?: string
  statusInIndent?: boolean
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
}

export const SidebarDelegatedTaskGroup = memo(function SidebarDelegatedTaskGroup({
  group,
  expanded,
  onToggleExpand,
  onActivateParent,
  onActivateChild,
  nowMs,
  devices,
  projectName,
  currentRuntimeTask,
  splitGroupMemberships,
  unreadTaskKeys,
  imNotificationSettings,
  showDeviceMarker,
  stateDeviceId,
  parentIndentClassName,
  parentFallbackIndentClassName,
  childrenIndentOffsetClassName,
  statusInIndent = false,
  onOpenRuntimeTask,
  onMarkRuntimeTaskRead,
  onSetRuntimeTaskPinned,
  onRenameRuntimeTask,
  onArchiveRuntimeTask,
  onToggleRuntimeTaskNotification,
}: SidebarDelegatedTaskGroupProps) {
  const { t } = useTranslation('common')
  const { parent, children } = group
  const childStatuses = useDelegatedChildrenStatuses(children)
  const { hidden: archiveHiddenMask, hostActive: archiveHostMask } = useArchiveStateMasks(
    parent,
    children
  )
  const parentHiddenByArchive = archiveHiddenMask[0] === true

  const parentSplitGroup = getRuntimeTaskSplitGroup(
    splitGroupMemberships,
    parent.workspace,
    parent.task
  )
  const parentSelected =
    parentSplitGroup?.active ||
    isRuntimeTaskSelected(currentRuntimeTask, parent.workspace, parent.task)
  const parentAlreadyFocused = parentSplitGroup
    ? parentSplitGroup.focused
    : isRuntimeTaskSelected(currentRuntimeTask, parent.workspace, parent.task)

  const visibleStatuses: ChildThreadStatus[] = []
  const visibleSelectedMask: boolean[] = []
  const selectedChildMask: boolean[] = []
  let hasActiveChildArchiveHost = false
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!
    const childSplitGroup = getRuntimeTaskSplitGroup(
      splitGroupMemberships,
      child.workspace,
      child.task
    )
    const isSelected = Boolean(
      childSplitGroup?.active ||
      isRuntimeTaskSelected(currentRuntimeTask, child.workspace, child.task)
    )
    selectedChildMask.push(isSelected)
    if (archiveHostMask[index + 1] === true) {
      hasActiveChildArchiveHost = true
    }
    if (archiveHiddenMask[index + 1] !== true) {
      visibleSelectedMask.push(isSelected)
      visibleStatuses.push(childStatuses[index] ?? 'idle')
    }
  }

  const hasVisibleChildren = visibleStatuses.length > 0
  const panelId = useId()
  const toggleLabel = expanded
    ? t('workbench.collapse_delegated_tasks', '收起委派对话')
    : t('workbench.expand_delegated_tasks', '展开委派对话')

  const leadingChevron = hasVisibleChildren ? (
    <Tooltip
      label={toggleLabel}
      testId={`runtime-task-delegation-toggle-tooltip-${parent.task.taskId}`}
    >
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={`runtime-task-delegation-toggle-${parent.task.taskId}`}
        aria-label={toggleLabel}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={event => {
          event.stopPropagation()
          onToggleExpand(group.key)
        }}
        onDoubleClick={event => {
          event.stopPropagation()
        }}
        className="mr-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[rgb(var(--color-sidebar-text-muted))] hover:bg-[rgb(var(--color-sidebar-hover))] hover:text-[rgb(var(--color-sidebar-text-primary))] focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus"
      >
        <ChevronRight
          className={cn(
            'h-3 w-3 transition-transform duration-150 motion-reduce:transition-none',
            expanded && 'rotate-90'
          )}
          aria-hidden="true"
        />
      </ControlButton>
    </Tooltip>
  ) : undefined

  const collapsedSummary =
    !expanded && hasVisibleChildren ? (
      <SegmentedDelegationRing statuses={visibleStatuses} parentTaskId={parent.task.taskId} />
    ) : undefined

  const effectiveParentIndent = hasVisibleChildren
    ? parentIndentClassName
    : (parentFallbackIndentClassName ?? parentIndentClassName)

  const shouldMountOrphans =
    parentHiddenByArchive && (hasVisibleChildren || hasActiveChildArchiveHost)
  const shouldMountExpandedChildren =
    !parentHiddenByArchive && expanded && (hasVisibleChildren || hasActiveChildArchiveHost)
  const shouldMountCollapsedArchiveChildren =
    !parentHiddenByArchive && !expanded && hasActiveChildArchiveHost

  return (
    <div
      className={cn(!parentHiddenByArchive && 'sidebar-delegation-group')}
      data-testid={`runtime-task-delegation-group-${parent.task.taskId}`}
      data-delegation-expanded={expanded ? 'true' : 'false'}
    >
      <RuntimeTaskRow
        nowMs={nowMs}
        workspace={parent.workspace}
        devices={devices}
        task={parent.task}
        projectName={projectName}
        selected={parentSelected}
        splitGroup={parentSplitGroup}
        unread={unreadTaskKeys.has(getRuntimeTaskReminderItemKey(parent.workspace, parent.task))}
        marked={parent.task.pinned}
        indentClassName={effectiveParentIndent}
        statusInIndent={statusInIndent}
        imNotificationSettings={imNotificationSettings}
        showDeviceMarker={showDeviceMarker}
        stateDeviceId={stateDeviceId ?? parent.workspace.deviceId}
        leadingAccessory={leadingChevron}
        trailingAccessory={collapsedSummary}
        onAfterOpen={
          hasVisibleChildren ? () => onActivateParent(group.key, parentAlreadyFocused) : undefined
        }
        onOpenRuntimeTask={onOpenRuntimeTask}
        onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
        onSetRuntimeTaskPinned={onSetRuntimeTaskPinned}
        onRenameRuntimeTask={onRenameRuntimeTask}
        onArchiveRuntimeTask={onArchiveRuntimeTask}
        onToggleRuntimeTaskNotification={onToggleRuntimeTaskNotification}
      />
      {shouldMountOrphans ? (
        <div
          data-testid={`runtime-task-delegation-orphans-${parent.task.taskId}`}
          data-delegated-drag-disabled="true"
          className="flex flex-col gap-0.5"
        >
          {children.map((child, index) => {
            const childSplitGroup = getRuntimeTaskSplitGroup(
              splitGroupMemberships,
              child.workspace,
              child.task
            )
            const childSelected = selectedChildMask[index] === true
            const childHidden = archiveHiddenMask[index + 1] === true
            return (
              <div
                key={getRuntimeTaskReminderItemKey(child.workspace, child.task)}
                className={cn(childHidden && 'hidden')}
              >
                <RuntimeTaskRow
                  nowMs={nowMs}
                  workspace={child.workspace}
                  devices={devices}
                  task={child.task}
                  projectName={projectName}
                  selected={childSelected}
                  splitGroup={childSplitGroup}
                  unread={unreadTaskKeys.has(
                    getRuntimeTaskReminderItemKey(child.workspace, child.task)
                  )}
                  marked={child.task.pinned}
                  indentClassName={parentFallbackIndentClassName ?? parentIndentClassName}
                  statusInIndent={statusInIndent}
                  imNotificationSettings={imNotificationSettings}
                  showDeviceMarker={showDeviceMarker}
                  stateDeviceId={stateDeviceId ?? child.workspace.deviceId}
                  onOpenRuntimeTask={onOpenRuntimeTask}
                  onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                  onSetRuntimeTaskPinned={onSetRuntimeTaskPinned}
                  onRenameRuntimeTask={onRenameRuntimeTask}
                  onArchiveRuntimeTask={onArchiveRuntimeTask}
                  onToggleRuntimeTaskNotification={onToggleRuntimeTaskNotification}
                />
              </div>
            )
          })}
        </div>
      ) : shouldMountExpandedChildren ? (
        <div
          id={panelId}
          data-testid={`runtime-task-delegation-children-${parent.task.taskId}`}
          data-expanded="true"
          className={cn(hasVisibleChildren && 'sidebar-delegation-children-enter')}
        >
          <div className={cn('relative', hasVisibleChildren && childrenIndentOffsetClassName)}>
            {hasVisibleChildren ? (
              <LuminousThreadSvg statuses={visibleStatuses} selectedMask={visibleSelectedMask} />
            ) : null}
            <div className={cn('flex flex-col gap-0.5', hasVisibleChildren && 'pl-8 pt-0.5')}>
              {children.map((child, index) => {
                const childSplitGroup = getRuntimeTaskSplitGroup(
                  splitGroupMemberships,
                  child.workspace,
                  child.task
                )
                const childSelected = selectedChildMask[index] === true
                const childHidden = archiveHiddenMask[index + 1] === true
                return (
                  <div
                    key={getRuntimeTaskReminderItemKey(child.workspace, child.task)}
                    className={cn('sidebar-delegation-child', childHidden && 'hidden')}
                    data-selected={childSelected ? 'true' : undefined}
                  >
                    <RuntimeTaskRow
                      nowMs={nowMs}
                      workspace={child.workspace}
                      devices={devices}
                      task={child.task}
                      projectName={projectName}
                      selected={childSelected}
                      splitGroup={childSplitGroup}
                      unread={unreadTaskKeys.has(
                        getRuntimeTaskReminderItemKey(child.workspace, child.task)
                      )}
                      marked={child.task.pinned}
                      indentClassName="pl-2"
                      delegatedChild
                      delegatedParentTaskId={parent.task.taskId}
                      imNotificationSettings={imNotificationSettings}
                      showDeviceMarker={showDeviceMarker}
                      stateDeviceId={stateDeviceId ?? child.workspace.deviceId}
                      onAfterOpen={() => onActivateChild(group.key)}
                      onOpenRuntimeTask={onOpenRuntimeTask}
                      onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                      onSetRuntimeTaskPinned={onSetRuntimeTaskPinned}
                      onRenameRuntimeTask={onRenameRuntimeTask}
                      onArchiveRuntimeTask={onArchiveRuntimeTask}
                      onToggleRuntimeTaskNotification={onToggleRuntimeTaskNotification}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      ) : shouldMountCollapsedArchiveChildren ? (
        <div
          data-testid={`runtime-task-delegation-archive-hosts-${parent.task.taskId}`}
          aria-hidden="true"
          className="hidden"
        >
          {children.map((child, index) => {
            if (archiveHostMask[index + 1] !== true) return null
            const childSplitGroup = getRuntimeTaskSplitGroup(
              splitGroupMemberships,
              child.workspace,
              child.task
            )
            return (
              <RuntimeTaskRow
                key={getRuntimeTaskReminderItemKey(child.workspace, child.task)}
                nowMs={nowMs}
                workspace={child.workspace}
                devices={devices}
                task={child.task}
                projectName={projectName}
                selected={selectedChildMask[index] === true}
                splitGroup={childSplitGroup}
                unread={unreadTaskKeys.has(
                  getRuntimeTaskReminderItemKey(child.workspace, child.task)
                )}
                marked={child.task.pinned}
                indentClassName="pl-2"
                delegatedChild
                delegatedParentTaskId={parent.task.taskId}
                imNotificationSettings={imNotificationSettings}
                showDeviceMarker={showDeviceMarker}
                stateDeviceId={stateDeviceId ?? child.workspace.deviceId}
                onOpenRuntimeTask={onOpenRuntimeTask}
                onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                onSetRuntimeTaskPinned={onSetRuntimeTaskPinned}
                onRenameRuntimeTask={onRenameRuntimeTask}
                onArchiveRuntimeTask={onArchiveRuntimeTask}
                onToggleRuntimeTaskNotification={onToggleRuntimeTaskNotification}
              />
            )
          })}
        </div>
      ) : null}
    </div>
  )
})

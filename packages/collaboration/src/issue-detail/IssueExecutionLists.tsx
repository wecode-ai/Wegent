import { ChevronRight, Plus } from 'lucide-react'
import { useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationIssue, CollaborationStatus } from '../types'
import type {
  SharedIssueDetailDelivery,
  SharedIssueDetailDeliveryDetail,
  SharedIssueDetailTaskBinding,
  SharedIssueDetailTaskExecutionState,
} from './createSharedIssueDetailPort'
import { isExecutionActive } from './executionStatus'
import { IssueDeliveryRow } from './IssueDeliveryRow'
import {
  taskDeviceLabel,
  taskExecutionDotClass,
  taskExecutionStatusLabel,
} from './taskBindingPresentation'

const PREVIEW_LIMIT = 2

type CompactPanel = { open: boolean; toggle(): void }
type ProgressSegment = { count: number; state: 'approval' | 'active' | 'idle' | 'done' }

function ExecutionProgress({ segments }: { segments: readonly ProgressSegment[] }) {
  const activeSegments = segments.filter(segment => segment.count > 0)
  if (activeSegments.length <= 1) return null
  return (
    <span className="desktop-issue-work-progress" aria-hidden="true">
      {activeSegments.map(segment => (
        <i key={segment.state} data-state={segment.state} style={{ flexGrow: segment.count }} />
      ))}
    </span>
  )
}

function ExecutionListSection({
  title,
  compact,
  count,
  countLabel,
  progress,
  testId,
  listTestId,
  toggleTestId,
  countTestId,
  actions,
  translate,
  children,
}: {
  title: string
  compact?: CompactPanel
  count: number
  countLabel?: string
  progress?: readonly ProgressSegment[]
  testId: string
  listTestId: string
  toggleTestId: string
  countTestId?: string
  actions?: ReactNode
  translate: CollaborationTranslate
  children(expanded: boolean): ReactNode
}) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const canExpand = count > PREVIEW_LIMIT

  if (count === 0 && !actions && (!compact || !countTestId)) return null

  if (compact) {
    return (
      <section className="desktop-issue-work-section" data-testid={testId}>
        <ControlButton
          variant="unstyled"
          type="button"
          className="desktop-issue-work-trigger"
          id={id + '-title'}
          data-testid={toggleTestId}
          aria-controls={id}
          aria-expanded={compact.open}
          onClick={compact.toggle}
        >
          <strong>{title}</strong>
          <span data-testid={countTestId}>{countLabel ?? count}</span>
          {progress ? <ExecutionProgress segments={progress} /> : null}
          <ChevronRight aria-hidden="true" size={12} />
        </ControlButton>
        {compact.open && actions ? (
          <div className="desktop-issue-work-inline-actions">{actions}</div>
        ) : null}
        <div
          id={id}
          role="region"
          aria-labelledby={id + '-title'}
          hidden={!compact.open}
          data-testid={listTestId}
          className="desktop-issue-work-panel"
        >
          {compact.open ? (
            <>
              {children(expanded)}
              {canExpand ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={toggleTestId + '-show-all'}
                  aria-expanded={expanded}
                  onClick={() => setExpanded(current => !current)}
                  className="task-detail-workspace-ghost-action"
                >
                  {expanded
                    ? translate('todo.collapse', '收起')
                    : translate('todo.view_all_count', '查看全部 {{count}} 个', { count })}
                </ControlButton>
              ) : null}
            </>
          ) : null}
        </div>
      </section>
    )
  }

  return (
    <section className="task-detail-workspace-section" data-testid={testId}>
      <div className="task-detail-workspace-section-head">
        <h3 id={`${id}-title`} className="task-detail-workspace-section-title">
          {title}
        </h3>
        <span className="task-detail-workspace-count" data-testid={countTestId}>
          {count}
        </span>
        <div className="task-detail-workspace-section-actions">
          {canExpand ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={toggleTestId}
              aria-controls={id}
              aria-expanded={expanded}
              onClick={() => {
                if (listRef.current) listRef.current.scrollTop = 0
                setExpanded(current => !current)
              }}
              className="task-detail-workspace-ghost-action"
            >
              {expanded
                ? translate('todo.collapse', '收起')
                : translate('todo.view_all_count', '查看全部 {{count}} 个', {
                    count,
                  })}
            </ControlButton>
          ) : null}
          {actions}
        </div>
      </div>
      <div
        id={id}
        ref={listRef}
        role="region"
        aria-labelledby={`${id}-title`}
        tabIndex={expanded ? 0 : undefined}
        data-testid={listTestId}
        className="task-detail-flat-task-list"
      >
        {children(expanded)}
      </div>
    </section>
  )
}

type LinkedEntry =
  | { kind: 'task'; task: SharedIssueDetailTaskBinding }
  | { kind: 'child'; child: CollaborationIssue }

export function IssueLinkedTasks({
  tasks,
  childOnly,
  compact,
  childItems,
  statusOptions,
  statusDotClasses,
  taskExecutionStates,
  deviceNamesById,
  selectedTaskId,
  showCurrentTaskOnly,
  linkedTaskAction,
  onCreateTask,
  createTaskRef,
  createTaskLabel,
  onOpenTaskConversation,
  onOpenChildTask,
  translate,
}: {
  childOnly?: boolean
  tasks: SharedIssueDetailTaskBinding[]
  compact?: CompactPanel
  childItems: CollaborationIssue[]
  statusOptions: CollaborationStatus[]
  statusDotClasses: Readonly<Record<string, string>>
  taskExecutionStates?: Readonly<Record<string, SharedIssueDetailTaskExecutionState>>
  deviceNamesById?: Readonly<Record<string, string>>
  selectedTaskId?: string | null
  showCurrentTaskOnly?: boolean
  linkedTaskAction?: ReactNode
  onCreateTask?: () => void
  createTaskRef?: Ref<HTMLButtonElement>
  createTaskLabel?: string
  onOpenTaskConversation?: (task: SharedIssueDetailTaskBinding) => void
  onOpenChildTask?: (child: CollaborationIssue) => void
  translate: CollaborationTranslate
}) {
  const hasCompactPanel = Boolean(compact)
  const progress = useMemo(() => {
    if (!hasCompactPanel) return
    const counts = { approval: 0, active: 0, idle: 0, done: 0 }
    for (const task of tasks) {
      const status = taskExecutionStates?.[String(task.id)]?.status
      if (status === 'waiting_approval') counts.approval++
      else if (status && isExecutionActive(status)) counts.active++
      else if (status) counts.done++
      else counts.idle++
    }
    for (const child of childItems) {
      if (child.status === 'completed') counts.done++
      else if (child.status === 'in_progress' || child.status === 'in_review') counts.active++
      else counts.idle++
    }
    return counts
  }, [hasCompactPanel, tasks, childItems, taskExecutionStates])
  const shouldRenderEntries = !compact || compact.open
  const tasksByRecency = useMemo(
    () =>
      shouldRenderEntries
        ? [...tasks].sort(
            (left, right) => Date.parse(right.linked_at ?? '') - Date.parse(left.linked_at ?? '')
          )
        : [],
    [shouldRenderEntries, tasks]
  )
  const entries = useMemo<LinkedEntry[]>(() => {
    if (!shouldRenderEntries) return []
    const activeIds = new Set<string>()
    const active: LinkedEntry[] = []
    for (const task of tasks) {
      if (isExecutionActive(taskExecutionStates?.[String(task.id)]?.status)) {
        activeIds.add(String(task.id))
        active.push({ kind: 'task', task })
      }
    }
    return [
      ...active,
      ...childItems.map(child => ({ kind: 'child' as const, child })),
      ...tasksByRecency
        .filter(task => !activeIds.has(String(task.id)))
        .map(task => ({ kind: 'task' as const, task })),
    ]
  }, [childItems, shouldRenderEntries, tasks, tasksByRecency, taskExecutionStates])

  return (
    <ExecutionListSection
      compact={compact}
      title={
        childOnly
          ? compact
            ? translate('todo.sub_issues_short', '子 Issue')
            : translate('todo.sub_issues', '子 Issue')
          : compact && !showCurrentTaskOnly
            ? translate('todo.my_tasks', '我的任务')
            : showCurrentTaskOnly
              ? translate('todo.current_running_task')
              : translate('todo.linked_tasks', '关联任务')
      }
      count={tasks.length + childItems.length}
      countLabel={childOnly && progress ? progress.done + '/' + childItems.length : undefined}
      progress={
        progress && ((childOnly && childItems.length > 0) || tasks.length > 1)
          ? (['approval', 'active', 'idle', 'done'] as const).map(state => ({
              state,
              count: progress[state],
            }))
          : undefined
      }
      testId={childOnly ? 'cloud-todo-children' : 'cloud-todo-tasks'}
      listTestId={childOnly ? 'cloud-todo-child-list' : 'cloud-todo-task-list'}
      toggleTestId={childOnly ? 'cloud-todo-toggle-children' : 'cloud-todo-toggle-tasks'}
      countTestId={childOnly ? undefined : 'cloud-todo-execution-task-count'}
      translate={translate}
      actions={
        linkedTaskAction || onCreateTask ? (
          <>
            {linkedTaskAction}
            {onCreateTask ? (
              <ControlButton
                variant="unstyled"
                ref={createTaskRef}
                type="button"
                data-testid={childOnly ? 'issue-children-add-child' : 'cloud-todo-create-task'}
                onClick={() => onCreateTask()}
                className="task-detail-workspace-ghost-action"
              >
                <Plus aria-hidden="true" className="h-3.5 w-3.5" />
                {createTaskLabel ?? translate('todo.new_task', '新建任务')}
              </ControlButton>
            ) : null}
          </>
        ) : null
      }
    >
      {expanded =>
        (expanded ? entries : entries.slice(0, PREVIEW_LIMIT)).map(entry => {
          if (entry.kind === 'child') {
            const { child } = entry
            const assignee =
              child.assignee_agent_name ?? child.assignee_team_name ?? child.assignee_name
            const status =
              statusOptions.find(option => option.id === child.status)?.name ?? child.status
            const canOpen = Boolean(onOpenChildTask) && child.can_view_detail !== false
            return (
              <ControlButton
                variant="unstyled"
                key={`child-${child.id}`}
                type="button"
                data-testid={`cloud-todo-open-child-task-${child.id}`}
                disabled={!canOpen}
                onClick={() => onOpenChildTask?.(child)}
                className="task-detail-flat-task-row"
              >
                <span
                  className={`task-detail-flat-task-dot ${statusDotClasses[child.status] ?? ''}`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-text-primary">
                    {child.title}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-text-muted">
                    {status}
                    {assignee ? ` · ${assignee}` : ''}
                  </span>
                </span>
                {canOpen ? <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" /> : null}
              </ControlButton>
            )
          }
          const { task } = entry
          const selected = selectedTaskId === task.task_id
          const state = taskExecutionStates?.[String(task.id)]
          const deviceLabel = taskDeviceLabel(task, deviceNamesById)
          const pending = task.stand_in_pending === true && !state
          return (
            <ControlButton
              variant="unstyled"
              key={`task-${task.id}`}
              type="button"
              data-testid={`cloud-todo-open-task-conversation-${task.id}`}
              data-selected={selected ? 'true' : 'false'}
              disabled={pending || !onOpenTaskConversation}
              onClick={() => onOpenTaskConversation?.(task)}
              className="task-detail-flat-task-row"
            >
              <span
                className={`task-detail-flat-task-dot ${state ? taskExecutionDotClass(state.status) : selected ? 'is-selected' : 'is-idle'}`}
              />
              <span className="min-w-0 flex-1">
                <span
                  className="block truncate text-sm font-medium text-text-primary"
                  title={task.task_title || task.task_id}
                >
                  {task.task_title || task.task_id}
                </span>
                <span className="mt-0.5 block truncate text-xs text-text-muted" title={deviceLabel}>
                  {deviceLabel} ·{' '}
                  {pending
                    ? translate('todo.assistant_task_pending', '等待助理处理')
                    : selected
                      ? translate('todo.current_conversation', '当前会话')
                      : state?.waitingForUserInput && onOpenTaskConversation
                        ? translate('todo.open_conversation_to_reply', '打开会话回复')
                        : translate('todo.expand_conversation', '点击展开会话')}
                </span>
              </span>
              {state ? (
                <span
                  className="task-detail-flat-task-status"
                  data-status={state.waitingForUserInput ? 'waiting_user_input' : state.status}
                  data-testid={`cloud-todo-task-status-${task.id}`}
                >
                  <span className="task-detail-flat-task-status-dot" aria-hidden="true" />
                  {state.waitingForUserInput
                    ? translate('todo.execution_waiting_user_input', '等待人工回复')
                    : taskExecutionStatusLabel(state.status, translate)}
                </span>
              ) : null}
              {!pending && <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />}
            </ControlButton>
          )
        })
      }
    </ExecutionListSection>
  )
}

export function IssueDeliveries({
  deliveries,
  compact,
  getDelivery,
  memberName,
  onOpen,
  translate,
}: {
  deliveries: SharedIssueDetailDelivery[]
  compact?: CompactPanel
  getDelivery(id: string): Promise<SharedIssueDetailDeliveryDetail>
  memberName(id: number): string | null
  onOpen(id: string): void
  translate: CollaborationTranslate
}) {
  return (
    <ExecutionListSection
      compact={compact}
      title={translate('todo.deliveries', '交付')}
      count={deliveries.length}
      testId="todo-detail-deliveries"
      listTestId="todo-detail-delivery-list"
      toggleTestId="todo-detail-toggle-deliveries"
      translate={translate}
    >
      {expanded =>
        (expanded ? deliveries : deliveries.slice(0, PREVIEW_LIMIT)).map(delivery => (
          <IssueDeliveryRow
            key={delivery.id}
            delivery={delivery}
            summaryOnly={Boolean(compact)}
            getDelivery={getDelivery}
            memberName={memberName}
            onOpen={onOpen}
            translate={translate}
          />
        ))
      }
    </ExecutionListSection>
  )
}

import { ChildIssueStatus } from './ChildIssueStatus'
import { ChevronRight, Plus } from 'lucide-react'
import { useId, useMemo, useState, type ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationIssue, CollaborationProject } from '../types'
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
import { Tooltip } from '../controls/Tooltip'

const PREVIEW_LIMIT = 2

type CompactPanel = { open: boolean; toggle(): void }
type ProgressSegment = {
  count: number
  state: 'approval' | 'active' | 'idle' | 'done'
}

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
  compact: CompactPanel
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
  const canExpand = count > PREVIEW_LIMIT

  if (count === 0 && !actions && !countTestId) return null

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
                  : translate('todo.view_all_count', '查看全部 {{count}} 个', {
                      count,
                    })}
              </ControlButton>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  )
}

type LinkedEntry =
  | { kind: 'task'; task: SharedIssueDetailTaskBinding }
  | { kind: 'child'; child: CollaborationIssue }

export function IssueLinkedTasks({
  tasks,
  childProgress,
  compact,
  childItems,
  project,
  statusDotClasses,
  taskExecutionStates,
  deviceNamesById,
  selectedTaskId,
  showCurrentTaskOnly,
  linkedTaskAction,
  onCreateTask,
  createTaskLabel,
  onOpenTaskConversation,
  onOpenChildTask,
  unlinkChild,
  translate,
}: {
  childProgress?: Readonly<Record<ProgressSegment['state'], number>>
  tasks: SharedIssueDetailTaskBinding[]
  compact: CompactPanel
  childItems: CollaborationIssue[]
  project?: CollaborationProject
  statusDotClasses: Readonly<Record<string, string>>
  taskExecutionStates?: Readonly<Record<string, SharedIssueDetailTaskExecutionState>>
  deviceNamesById?: Readonly<Record<string, string>>
  selectedTaskId?: string | null
  showCurrentTaskOnly?: boolean
  linkedTaskAction?: ReactNode
  onCreateTask?: () => void
  createTaskLabel?: string
  onOpenTaskConversation?: (task: SharedIssueDetailTaskBinding) => void
  onOpenChildTask?: (child: CollaborationIssue) => void
  unlinkChild?: (child: CollaborationIssue) => ReactNode
  translate: CollaborationTranslate
}) {
  const childOnly = childProgress !== undefined
  const progress = useMemo(() => {
    if (childProgress) return childProgress
    const counts = { approval: 0, active: 0, idle: 0, done: 0 }
    if (taskExecutionStates) {
      for (const task of tasks) {
        const status = taskExecutionStates[String(task.id)]?.status
        if (status === 'waiting_approval') counts.approval++
        else if (status && isExecutionActive(status)) counts.active++
        else if (status) counts.done++
        else counts.idle++
      }
    } else {
      counts.idle = tasks.length
    }
    return counts
  }, [tasks, childProgress, taskExecutionStates])
  const shouldRenderEntries = compact.open
  const canFilter =
    childOnly && shouldRenderEntries && progress.done > 0 && progress.done < childItems.length
  const [incompleteOnly, setIncompleteOnly] = useState(false)
  if (incompleteOnly && !canFilter) setIncompleteOnly(false)
  const tasksByRecency = useMemo(
    () =>
      shouldRenderEntries
        ? [...tasks].sort(
            (left, right) => Date.parse(right.linked_at ?? '') - Date.parse(left.linked_at ?? '')
          )
        : [],
    [shouldRenderEntries, tasks]
  )
  const { entries, incomplete } = useMemo(() => {
    const entries: LinkedEntry[] = []
    const incomplete: LinkedEntry[] = []
    if (!shouldRenderEntries) return { entries, incomplete }
    const activeIds = new Set<string>()
    for (const task of tasks) {
      if (isExecutionActive(taskExecutionStates?.[String(task.id)]?.status)) {
        activeIds.add(String(task.id))
        entries.push({ kind: 'task', task })
      }
    }
    for (const child of childItems) {
      const entry = { kind: 'child' as const, child }
      entries.push(entry)
      if (canFilter && child.status !== 'completed') incomplete.push(entry)
    }
    for (const task of tasksByRecency) {
      if (!activeIds.has(String(task.id))) entries.push({ kind: 'task', task })
    }
    return { entries, incomplete }
  }, [canFilter, childItems, shouldRenderEntries, tasks, tasksByRecency, taskExecutionStates])
  const filtered = canFilter && incompleteOnly
  const visibleEntries = filtered ? incomplete : entries

  return (
    <ExecutionListSection
      compact={compact}
      title={
        childOnly
          ? translate('todo.sub_issues_short', '子事项')
          : !showCurrentTaskOnly
            ? translate('todo.my_tasks', '我的任务')
            : translate('todo.current_running_task')
      }
      count={filtered ? incomplete.length : tasks.length + childItems.length}
      countLabel={childOnly ? progress.done + '/' + childItems.length : undefined}
      progress={
        (childOnly && childItems.length > 0) || tasks.length > 1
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
        canFilter || linkedTaskAction || onCreateTask ? (
          <>
            {canFilter ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="issue-children-filter-incomplete"
                onClick={() => setIncompleteOnly(current => !current)}
                className="task-detail-workspace-ghost-action"
              >
                {filtered
                  ? translate('todo.sub_issues_clear_filter', '返回全部')
                  : translate('todo.sub_issues_incomplete_only', '只看未完成（{{count}}）', {
                      count: incomplete.length,
                    })}
              </ControlButton>
            ) : null}
            {linkedTaskAction}
            {onCreateTask ? (
              <ControlButton
                variant="unstyled"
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
        (expanded ? visibleEntries : visibleEntries.slice(0, PREVIEW_LIMIT)).map(entry => {
          if (entry.kind === 'child') {
            const { child } = entry
            const assignee =
              child.assignee_agent_name ?? child.assignee_team_name ?? child.assignee_name
            const canOpen = Boolean(onOpenChildTask) && child.can_view_detail !== false
            return (
              <div key={child.id} className="flex min-w-0 items-center">
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`cloud-todo-open-child-task-${child.id}`}
                  disabled={!canOpen}
                  onClick={() => onOpenChildTask?.(child)}
                  className="task-detail-flat-task-row min-w-0 flex-1"
                >
                  <span
                    className={`task-detail-flat-task-dot ${statusDotClasses[child.status] ?? ''}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-text-primary">
                      {child.title}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-text-muted">
                      {child.project_name && `${child.project_name} · ${child.id} · `}
                      <ChildIssueStatus child={child} project={project} translate={translate} />
                      {assignee ? ` · ${assignee}` : ''}
                    </span>
                  </span>
                  {canOpen ? <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" /> : null}
                </ControlButton>
                {unlinkChild?.(child)}
              </div>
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
                <Tooltip
                  label={(task.task_title || task.task_id) ?? ''}
                  onlyWhenTruncated="not-full"
                >
                  <span className="block truncate text-sm font-medium text-text-primary">
                    {task.task_title || task.task_id}
                  </span>
                </Tooltip>
                <Tooltip label={deviceLabel ?? ''} onlyWhenTruncated="not-full">
                  <span className="mt-0.5 block truncate text-xs text-text-muted">
                    {deviceLabel} ·{' '}
                    {pending
                      ? translate('todo.assistant_task_pending', '等待助理处理')
                      : selected
                        ? translate('todo.current_conversation', '当前会话')
                        : state?.waitingForUserInput && onOpenTaskConversation
                          ? translate('todo.open_conversation_to_reply', '打开会话回复')
                          : translate('todo.expand_conversation', '点击展开会话')}
                  </span>
                </Tooltip>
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
  compact: CompactPanel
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
            key={`${delivery.id}:${delivery.version}`}
            delivery={delivery}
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

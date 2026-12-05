import { ChevronRight, Plus } from 'lucide-react'
import { useId, useRef, useState, type ReactNode, type Ref } from 'react'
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

function ExecutionListSection({
  title,
  count,
  testId,
  listTestId,
  toggleTestId,
  countTestId,
  actions,
  translate,
  children,
}: {
  title: string
  count: number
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

  if (count === 0 && !actions) return null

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
  tasks: SharedIssueDetailTaskBinding[]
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
  const activeTasks = tasks.filter(task =>
    isExecutionActive(taskExecutionStates?.[String(task.id)]?.status)
  )
  const activeIds = new Set(activeTasks.map(task => task.id))
  const recentTasks = tasks
    .filter(task => !activeIds.has(task.id))
    .sort((left, right) => Date.parse(right.linked_at ?? '') - Date.parse(left.linked_at ?? ''))
  const entries: LinkedEntry[] = [
    ...activeTasks.map(task => ({ kind: 'task' as const, task })),
    ...childItems.map(child => ({ kind: 'child' as const, child })),
    ...recentTasks.map(task => ({ kind: 'task' as const, task })),
  ]

  return (
    <ExecutionListSection
      title={
        showCurrentTaskOnly
          ? translate('todo.current_running_task')
          : translate('todo.linked_tasks', '关联任务')
      }
      count={entries.length}
      testId="cloud-todo-tasks"
      listTestId="cloud-todo-task-list"
      toggleTestId="cloud-todo-toggle-tasks"
      countTestId="cloud-todo-execution-task-count"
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
                data-testid="cloud-todo-create-task"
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
  getDelivery,
  memberName,
  onOpen,
  translate,
}: {
  deliveries: SharedIssueDetailDelivery[]
  getDelivery(id: string): Promise<SharedIssueDetailDeliveryDetail>
  memberName(id: number): string | null
  onOpen(id: string): void
  translate: CollaborationTranslate
}) {
  return (
    <ExecutionListSection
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

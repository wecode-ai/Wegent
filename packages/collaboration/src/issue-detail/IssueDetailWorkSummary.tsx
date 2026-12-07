import { Bot, ChevronRight, CircleCheck } from 'lucide-react'
import { useId, useState, type ReactNode, type Ref } from 'react'
import { ProgressBar } from '../controls/ProgressBar'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import { Button as ControlButton } from '../markdown/Button'
import { ExecutionConfigurationNotice } from '../runtime-profile/ExecutionConfigurationNotice'
import { IssueHierarchySummary } from './IssueHierarchySummary'
import { IssueLinkedTasks, IssueDeliveries } from './IssueExecutionLists'
import { executionDisplayStatus } from './executionStatus'
import { columnDotClasses, memberNameById } from './issueEditorSupport'
import type { IssueDetailViewModel } from './IssueDetailMainView'

type WorkSection = 'tasks' | 'children' | 'deliveries'

export function IssueDetailWorkSummary({
  model,
  approvalRef,
  coordination,
}: {
  model: IssueDetailViewModel
  approvalRef: Ref<HTMLDivElement>
  coordination?: ReactNode
}) {
  const {
    props,
    item,
    project,
    childItems,
    displayedTasks,
    executionChildItems,
    executionTaskCount,
    deliveries,
    editorPort,
    editable,
    editProps,
    effectiveTasks,
    canStartWork,
    personalTaskAction,
    personalTaskActionRef,
    projectMembers,
    statusOptions,
    openDelivery,
    t,
  } = model
  const id = useId()
  const [selection, setSelection] = useState<WorkSection | null | undefined>(undefined)
  const hasSelectedTask = Boolean(
    props.selectedTaskId && displayedTasks.some(task => task.task_id === props.selectedTaskId)
  )
  const activeSection = selection === undefined ? (hasSelectedTask ? 'tasks' : null) : selection

  if (!item) return null
  const canOpenChild = props.onOpenRelatedIssue
  const children = canOpenChild ? childItems.filter(issue => issue.can_view_detail !== false) : []
  const completedChildren = children.filter(issue => issue.status === 'completed').length
  const taskStates = displayedTasks.map(task =>
    executionDisplayStatus(props.taskExecutionStates?.[String(task.id)]?.status)
  )
  const waiting = taskStates.filter(status => status === 'waiting_approval').length
  const running = taskStates.filter(status => status === 'running' || status === 'starting').length
  const finished =
    taskStates.filter(
      status =>
        status === 'succeeded' ||
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'skipped'
    ).length + executionChildItems.filter(issue => issue.status === 'completed').length
  const runningChildren = children.filter(issue => issue.status === 'in_progress').length
  const activeTaskIndex = taskStates.findIndex(
    status => status === 'running' || status === 'starting'
  )
  const activeTask = displayedTasks[activeTaskIndex]
  const openConversation = props.onOpenTaskConversation
  const reviewColumn = statusOptions.find(option => option.id === 'in_review')
  const canMoveToReview =
    editable &&
    reviewColumn &&
    children.length > 0 &&
    completedChildren === children.length &&
    (item.status === 'pending' || item.status === 'in_progress')
  const owner = project?.project_store === 'local' ? 0 : props.currentUserId
  const onlyMyTasks =
    owner != null &&
    displayedTasks.length > 0 &&
    executionTaskCount === displayedTasks.length &&
    displayedTasks.every(task => String(task.task_user_id) === String(owner))
  const createTask =
    canStartWork || personalTaskAction || executionTaskCount > 0 ? props.onCreateTask : undefined
  const linkedTaskAction = props.linkedTaskAction?.(effectiveTasks)
  const starter =
    canStartWork && !personalTaskAction && !model.hasExecutionDetails
      ? props.defaultAssistant
      : undefined
  const tasksLabel = props.showCurrentTaskOnly
    ? t('todo.current_running_task')
    : onlyMyTasks || (personalTaskAction && !executionTaskCount)
      ? t('todo.issue_my_tasks')
      : t('todo.linked_tasks')

  const groups: {
    key: WorkSection
    label: string
    detail: string | number
    status: ReactNode
    present: boolean
  }[] = [
    {
      key: 'tasks',
      label: tasksLabel,
      detail: executionTaskCount,
      status:
        executionTaskCount > 1 ? (
          <WorkProgress
            complete={finished}
            running={running}
            waiting={waiting}
            total={executionTaskCount}
          />
        ) : null,
      present: Boolean(executionTaskCount),
    },
    {
      key: 'children',
      label: t('todo.parent_board_children'),
      detail: [completedChildren, children.length].join('/'),
      status: (
        <WorkProgress
          complete={completedChildren}
          running={runningChildren}
          total={children.length}
        />
      ),
      present: children.length > 0,
    },
    {
      key: 'deliveries',
      label: t('todo.deliveries'),
      detail: deliveries.length,
      status: null,
      present: deliveries.length > 0,
    },
  ]
  const sections = groups.filter(section => section.present)

  return (
    <section className="task-detail-overview" aria-label={t('todo.issue_work_summary')}>
      {item.execution_state === 'waiting_runtime' ? (
        <ExecutionConfigurationNotice issue={item} translate={t} compact />
      ) : null}
      {coordination ? (
        <CollapsibleRoot className="task-detail-overview-coordination">
          <CollapsibleTrigger
            className="task-detail-work-summary-link"
            data-testid="issue-work-summary-coordination"
          >
            {t('todo.coordinate_round')}
          </CollapsibleTrigger>
          <CollapsiblePanel>{coordination}</CollapsiblePanel>
        </CollapsibleRoot>
      ) : null}
      <div ref={approvalRef} className="task-detail-overview-approvals" />
      {activeTask ? (
        <div
          className="task-detail-approval-row task-detail-overview-secondary"
          data-testid="issue-work-summary-running"
        >
          <span className="task-detail-overview-agent" aria-hidden="true">
            <span className="task-detail-overview-live-dot" />
          </span>
          <span className="task-detail-approval-copy">
            <strong>{t('todo.issue_work_running')}</strong>
            <span className="truncate">{activeTask.task_title || activeTask.task_id}</span>
          </span>
          {openConversation ? (
            <ControlButton
              type="button"
              variant="secondary"
              size="sm"
              data-testid="issue-work-open-active-task"
              onClick={() => openConversation(activeTask)}
            >
              {t('todo.open_task_conversation')}
            </ControlButton>
          ) : null}
        </div>
      ) : canMoveToReview ? (
        <div
          className="task-detail-approval-row task-detail-overview-secondary"
          data-testid="issue-work-children-complete"
        >
          <span className="task-detail-overview-agent text-success" aria-hidden="true">
            <CircleCheck size={14} />
          </span>
          <span className="task-detail-approval-copy">
            <strong>{t('todo.issue_children_complete')}</strong>
          </span>
          <ControlButton
            type="button"
            variant="secondary"
            size="sm"
            data-testid="issue-work-move-to-review"
            disabled={model.fieldSaves.pendingFields.has('status')}
            onClick={() => void model.setStatus(reviewColumn.id)}
          >
            {t('todo.issue_move_to_status', undefined, { status: reviewColumn.name })}
          </ControlButton>
        </div>
      ) : null}
      {starter ? (
        <div className="task-detail-approval-row" data-testid="cloud-todo-default-assistant">
          <span className="task-detail-overview-agent" aria-hidden="true">
            <Bot size={14} />
          </span>
          <span className="task-detail-approval-copy">
            <strong>{starter.name}</strong>
            <span>{starter.description || starter.capabilitySummary}</span>
          </span>
          <ControlButton
            type="button"
            variant="secondary"
            size="sm"
            data-testid="cloud-todo-start-default-assistant"
            onClick={() => createTask?.()}
          >
            {t('todo.handoff_to_assistant', '交给{{name}}', { name: starter.name })}
          </ControlButton>
        </div>
      ) : null}
      {executionTaskCount === 0 && !starter && (createTask || linkedTaskAction) ? (
        <div
          className="task-detail-overview-start task-detail-approval-row"
          data-testid="cloud-todo-tasks"
        >
          <span className="task-detail-approval-copy">{t('todo.issue_no_linked_tasks')}</span>
          {linkedTaskAction}
          {createTask ? (
            <ControlButton
              ref={personalTaskAction ? personalTaskActionRef : undefined}
              type="button"
              variant="secondary"
              size="sm"
              data-testid="cloud-todo-create-task"
              onClick={() => createTask()}
            >
              {t('todo.create_personal_task', '创建任务')}
            </ControlButton>
          ) : null}
        </div>
      ) : null}
      {sections.length ? (
        <nav
          aria-label={t('todo.issue_work_summary')}
          className="task-detail-work-summary"
          data-testid="issue-work-summary"
        >
          {sections.map(({ key, label, detail, status }) => (
            <ControlButton
              key={key}
              variant="unstyled"
              type="button"
              aria-controls={`${id}-${key}`}
              aria-expanded={activeSection === key}
              aria-label={
                key === 'children'
                  ? `${label} ${t('todo.parent_board_progress', undefined, {
                      completed: completedChildren,
                      total: children.length,
                    })}`
                  : `${label} ${detail}`
              }
              className="task-detail-work-summary-link"
              data-testid={`issue-work-summary-${key}`}
              onClick={() => setSelection(activeSection === key ? null : key)}
            >
              <span>{label}</span>
              <span className="task-detail-work-summary-count">{detail}</span>
              {status}
              <ChevronRight aria-hidden="true" size={13} />
            </ControlButton>
          ))}
        </nav>
      ) : null}
      {sections.map(({ key, label }) => (
        <div
          key={key}
          id={`${id}-${key}`}
          role="region"
          aria-label={label}
          hidden={activeSection !== key}
          className="task-detail-overview-panel"
        >
          {key === 'tasks' && activeSection === key ? (
            <IssueLinkedTasks
              tasks={displayedTasks}
              createTaskRef={personalTaskAction ? personalTaskActionRef : undefined}
              createTaskLabel={t('todo.create_personal_task', '创建任务')}
              childItems={executionChildItems}
              statusOptions={statusOptions}
              statusDotClasses={columnDotClasses}
              taskExecutionStates={props.taskExecutionStates}
              deviceNamesById={props.deviceNamesById}
              selectedTaskId={props.selectedTaskId}
              showCurrentTaskOnly={props.showCurrentTaskOnly}
              onCreateTask={createTask}
              linkedTaskAction={linkedTaskAction}
              onOpenTaskConversation={props.onOpenTaskConversation}
              onOpenChildTask={props.onOpenChildTask}
              translate={t}
            />
          ) : key === 'children' && activeSection === key && canOpenChild ? (
            <IssueHierarchySummary
              item={item}
              allItems={children}
              onOpen={canOpenChild}
              onAddChild={editable ? editProps?.onAddChild : undefined}
              translate={t}
            />
          ) : key === 'deliveries' && activeSection === key ? (
            <IssueDeliveries
              deliveries={deliveries}
              getDelivery={editorPort.deliveries.get}
              memberName={userId => memberNameById(projectMembers, userId)}
              onOpen={deliveryId => void openDelivery(deliveryId)}
              translate={t}
            />
          ) : null}
        </div>
      ))}
    </section>
  )
}

function WorkProgress({
  complete,
  running,
  waiting = 0,
  total,
}: {
  complete: number
  running: number
  waiting?: number
  total: number
}) {
  if (!total) return null
  if (!running && !waiting)
    return (
      <span aria-hidden="true" className="task-detail-work-summary-progress">
        <ProgressBar value={(complete / total) * 100} label="" />
      </span>
    )
  const remaining = total - (complete + running + waiting)
  return (
    <span
      aria-hidden="true"
      className="task-detail-work-summary-progress task-detail-work-progress-segments"
    >
      {waiting > 0 ? <i data-state="waiting" style={{ flex: waiting }} /> : null}
      {running > 0 ? <i data-state="running" style={{ flex: running }} /> : null}
      {complete > 0 ? <i data-state="finished" style={{ flex: complete }} /> : null}
      {remaining > 0 ? <i style={{ flex: remaining }} /> : null}
    </span>
  )
}

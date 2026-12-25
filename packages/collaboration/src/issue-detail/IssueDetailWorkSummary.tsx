import { AlertCircle, Bot, LoaderCircle, UsersRound } from 'lucide-react'
import { useId, useMemo, useState, type ReactNode } from 'react'
import type { CollaborationIssue } from '../types'
import { taskExecutionStatusLabel } from './taskBindingPresentation'
import { Button as ControlButton } from '../markdown/Button'
import { ExecutionConfigurationNotice } from '../runtime-profile/ExecutionConfigurationNotice'
import { IssueDeliveries, IssueLinkedTasks } from './IssueExecutionLists'
import { columnDotClasses, memberNameById } from './issueEditorSupport'
import type { SharedIssueDetailTaskBinding } from './createSharedIssueDetailPort'
import type { IssueDetailViewModel } from './IssueDetailMainView'

const EMPTY_CHILDREN: CollaborationIssue[] = []
const EMPTY_TASKS: SharedIssueDetailTaskBinding[] = []

export function IssueDetailWorkSummary({
  model,
  coordination,
}: {
  model: IssueDetailViewModel
  coordination?: ReactNode
}) {
  const {
    props,
    item,
    isAITableEdit,
    canStartWork,
    personalTaskAction,
    hasExecutionDetails,
    executionTaskCount,
    displayedTasks,
    childItems,
    childProgress,
    statusOptions,
    effectiveTasks,
    deliveries,
    editorPort,
    projectMembers,
    openDelivery,
    editable,
    editProps,
    t,
  } = model
  const [opened, setOpened] = useState<'tasks' | 'children' | 'deliveries' | 'coordination' | null>(
    null
  )
  const [lastLinked, setLastLinked] = useState(model.linkedChild)
  if (lastLinked !== model.linkedChild) {
    setLastLinked(model.linkedChild)
    setOpened('children')
  }
  const coordinationId = useId()
  const taskSummary = useMemo(() => {
    if (!props.hasTaskApproval && !props.taskExecutionStates) return
    let approval: (typeof displayedTasks)[number] | undefined
    let approvalCount = 0
    let hasStarted = false
    let running: (typeof displayedTasks)[number] | undefined
    for (const task of displayedTasks) {
      const status = props.hasTaskApproval?.(task)
        ? 'waiting_approval'
        : props.taskExecutionStates?.[String(task.id)]?.status
      if (status && status !== 'unknown') hasStarted = true
      if (status === 'waiting_approval') {
        approval ??= task
        approvalCount++
      }
      if (status === 'running') running ??= task
    }
    if (approval) return { task: approval, status: 'waiting_approval' as const, approvalCount }
    if (running) return { task: running, status: 'running' as const }
    if (hasStarted) return { task: null, status: null }
  }, [displayedTasks, props.hasTaskApproval, props.taskExecutionStates])
  if (!item) return null
  function compactPanel(panel: Exclude<typeof opened, null>) {
    return {
      open: opened === panel,
      toggle: () => setOpened(current => (current === panel ? null : panel)),
    }
  }
  const addChild = editable ? editProps?.onAddChild : undefined
  const activeTask = taskSummary?.task ? taskSummary : undefined
  const startAction = opened !== 'tasks' && opened !== 'children' ? personalTaskAction : null
  const showIdle = startAction || (editable && !taskSummary)
  const activeTitle =
    activeTask?.status === 'waiting_approval'
      ? t('todo.issue_approval_count', '{{count}} 个任务等你批准', {
          count: activeTask.approvalCount,
        })
      : activeTask
        ? taskExecutionStatusLabel(activeTask.status, t)
        : null
  return (
    <div className="desktop-issue-work-summary">
      {coordination ? (
        <>
          <div className="desktop-issue-work-action">
            <span>
              <UsersRound size={15} aria-hidden="true" />
              {t('todo.coordinate_round')}
            </span>
            <ControlButton
              type="button"
              variant="unstyled"
              className="desktop-issue-open-conversation"
              data-testid="issue-work-summary-coordination"
              aria-controls={coordinationId}
              aria-expanded={opened === 'coordination'}
              onClick={() => compactPanel('coordination').toggle()}
            >
              {t('todo.issue_view_round', '查看轮次')}
            </ControlButton>
          </div>
          <div
            id={coordinationId}
            className="desktop-issue-work-panel"
            hidden={opened !== 'coordination'}
          >
            {coordination}
          </div>
        </>
      ) : null}
      {activeTask &&
      (activeTask.status === 'waiting_approval' ||
        (!coordination && item.execution_state !== 'waiting_runtime')) ? (
        <div className="desktop-issue-work-action" data-status={activeTask.status}>
          <span>
            {activeTask.status === 'waiting_approval' ? (
              <AlertCircle size={15} aria-hidden="true" />
            ) : (
              <LoaderCircle size={15} aria-hidden="true" className="motion-safe:animate-spin" />
            )}
            {activeTitle}
          </span>
          <span className="desktop-issue-work-task-name">
            {activeTask.status === 'waiting_approval'
              ? (props.renderTaskApprovalSummary?.(activeTask.task) ?? activeTask.task.task_title)
              : activeTask.task.task_title}
          </span>
          <div className="desktop-issue-work-actions">
            {props.onOpenTaskConversation ? (
              <ControlButton
                type="button"
                variant="unstyled"
                className="desktop-issue-open-conversation"
                data-testid="issue-work-summary-open-conversation"
                onClick={() => props.onOpenTaskConversation?.(activeTask.task)}
              >
                {activeTask.status === 'waiting_approval'
                  ? t('todo.issue_view_approval', '查看')
                  : t('todo.issue_open_conversation', '打开会话')}
              </ControlButton>
            ) : null}
            {activeTask.status === 'waiting_approval' &&
              props.renderTaskApprovalAction?.(
                activeTask.task,
                props.onReviewTaskApproval && (() => props.onReviewTaskApproval?.(activeTask.task))
              )}
          </div>
        </div>
      ) : !coordination && item.execution_state !== 'waiting_runtime' && showIdle ? (
        <>
          {!hasExecutionDetails &&
          effectiveTasks.length === 0 &&
          item.status !== 'completed' &&
          item.status !== 'cancelled' ? (
            <div className="desktop-issue-work-idle">
              <Bot size={15} aria-hidden="true" />
              {t('todo.no_linked_task', '暂无关联任务')}
            </div>
          ) : null}
          {startAction ? (
            <div className="desktop-issue-work-start" data-testid="issue-persistent-task-action">
              {startAction}
            </div>
          ) : null}
        </>
      ) : null}

      {canStartWork && !personalTaskAction && props.defaultAssistant && !hasExecutionDetails ? (
        <section
          className="task-detail-default-assistant"
          data-testid="cloud-todo-default-assistant"
        >
          <span className="task-detail-default-assistant-icon" aria-hidden="true">
            <Bot size={18} />
          </span>
          <span className="task-detail-default-assistant-copy">
            <strong>{props.defaultAssistant.name}</strong>
            <small>{props.defaultAssistant.description}</small>
            {props.defaultAssistant.capabilitySummary ? (
              <span>{props.defaultAssistant.capabilitySummary}</span>
            ) : null}
          </span>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="cloud-todo-start-default-assistant"
            onClick={() => props.onCreateTask?.()}
          >
            {t('todo.handoff_to_assistant', '交给{{name}}', {
              name: props.defaultAssistant.name,
            })}
          </ControlButton>
        </section>
      ) : null}

      <ExecutionConfigurationNotice key={item.id} issue={item} translate={t} compact />
      <IssueLinkedTasks
        key={`tasks-${item.id}`}
        tasks={displayedTasks}
        compact={compactPanel('tasks')}
        createTaskLabel={props.createTaskLabel ?? t('todo.create_personal_task', '创建任务')}
        childItems={EMPTY_CHILDREN}
        statusOptions={statusOptions}
        statusDotClasses={columnDotClasses}
        taskExecutionStates={props.taskExecutionStates}
        deviceNamesById={props.deviceNamesById}
        selectedTaskId={props.selectedTaskId}
        showCurrentTaskOnly={props.showCurrentTaskOnly}
        onCreateTask={
          canStartWork || personalTaskAction || executionTaskCount > 0
            ? props.onCreateTask
            : undefined
        }
        linkedTaskAction={props.linkedTaskAction?.(effectiveTasks)}
        onOpenTaskConversation={props.onOpenTaskConversation}
        onOpenChildTask={props.onOpenChildTask}
        translate={t}
      />
      {childItems.length > 0 || (isAITableEdit && Boolean(addChild)) ? (
        <IssueLinkedTasks
          key={`children-${item.id}`}
          compact={compactPanel('children')}
          childProgress={childProgress}
          tasks={EMPTY_TASKS}
          childItems={childItems}
          statusOptions={statusOptions}
          statusDotClasses={columnDotClasses}
          onOpenChildTask={props.onOpenRelatedIssue ?? props.onOpenChildTask}
          unlinkChild={model.unlinkChild}
          onCreateTask={addChild}
          createTaskLabel={t('todo.sub_issues_short', '子事项')}
          translate={t}
        />
      ) : null}
      <IssueDeliveries
        key={`deliveries-${item.id}`}
        deliveries={deliveries}
        compact={compactPanel('deliveries')}
        getDelivery={editorPort.deliveries.get}
        memberName={id => memberNameById(projectMembers, id)}
        onOpen={id => void openDelivery(id)}
        translate={t}
      />
    </div>
  )
}

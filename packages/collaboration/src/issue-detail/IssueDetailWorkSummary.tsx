import { AlertCircle, Bot, LoaderCircle, UsersRound } from 'lucide-react'
import { useId, useMemo, useState, type ReactNode } from 'react'
import { taskExecutionStatusLabel } from './taskBindingPresentation'
import { Button as ControlButton } from '../markdown/Button'
import { ExecutionConfigurationNotice } from '../runtime-profile/ExecutionConfigurationNotice'
import { IssueDeliveries, IssueLinkedTasks } from './IssueExecutionLists'
import { columnDotClasses, memberNameById } from './issueEditorSupport'
import type { SharedIssueDetailTaskBinding } from './createSharedIssueDetailPort'
import type { IssueDetailViewModel } from './IssueDetailMainView'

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
    isCreate,
    canStartWork,
    personalTaskAction,
    hasExecutionDetails,
    executionTaskCount,
    displayedTasks,
    executionChildItems,
    childItems,
    statusOptions,
    personalTaskActionRef,
    effectiveTasks,
    deliveries,
    editorPort,
    projectMembers,
    openDelivery,
    editable,
    editProps,
    t,
  } = model
  const desktopIssueLayout = props.desktopIssueLayout
  const [opened, setOpened] = useState<'tasks' | 'children' | 'deliveries' | 'coordination' | null>(
    null
  )
  const coordinationId = useId()
  const visibleChildren = useMemo(
    () => (desktopIssueLayout ? childItems.filter(child => child.can_view_detail !== false) : []),
    [childItems, desktopIssueLayout]
  )
  const taskSummary = useMemo(() => {
    if (!desktopIssueLayout || !props.taskExecutionStates) return
    let approval: (typeof displayedTasks)[number] | undefined
    let approvalCount = 0
    let hasStarted = false
    let running: (typeof displayedTasks)[number] | undefined
    for (const task of displayedTasks) {
      const status = props.taskExecutionStates[String(task.id)]?.status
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
  }, [desktopIssueLayout, displayedTasks, props.taskExecutionStates])
  if (!item) return null
  function compactPanel(panel: Exclude<typeof opened, null>) {
    return desktopIssueLayout
      ? {
          open: opened === panel,
          toggle: () => setOpened(current => (current === panel ? null : panel)),
        }
      : undefined
  }
  const addChild = editable ? editProps?.onAddChild : undefined
  const activeTask = taskSummary?.task ? taskSummary : undefined
  const idleTask =
    desktopIssueLayout && !taskSummary && props.onOpenTaskConversation
      ? (displayedTasks.find(task => task.task_id === props.selectedTaskId) ?? displayedTasks[0])
      : undefined
  const startAction = idleTask ? (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="issue-work-summary-continue-conversation"
      className="desktop-issue-open-conversation desktop-issue-primary-action"
      onClick={() => props.onOpenTaskConversation?.(idleTask)}
    >
      {t('todo.issue_continue_conversation', '在当前会话中继续')}
    </ControlButton>
  ) : desktopIssueLayout ? (
    personalTaskAction
  ) : null
  const showIdle = desktopIssueLayout && (startAction || (editable && !taskSummary))
  const activeTitle =
    activeTask?.status === 'waiting_approval'
      ? t('todo.issue_approval_count', '{{count}} 个任务等你批准', {
          count: activeTask.approvalCount,
        })
      : activeTask
        ? taskExecutionStatusLabel(activeTask.status, t)
        : null
  return (
    <div className={desktopIssueLayout ? 'desktop-issue-work-summary' : 'contents'}>
      {desktopIssueLayout && coordination ? (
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
              onClick={() => compactPanel('coordination')?.toggle()}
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
      ) : item.execution_state === 'waiting_runtime' ? null : activeTask ? (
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
            {activeTask.status === 'waiting_approval' && props.onReviewTaskApproval ? (
              <ControlButton
                type="button"
                variant="unstyled"
                className="desktop-issue-open-conversation desktop-issue-primary-action"
                data-testid="issue-work-summary-review-approval"
                onClick={() => props.onReviewTaskApproval?.(activeTask.task)}
              >
                {t('todo.issue_review_approval', '前往批准')}
              </ControlButton>
            ) : null}
          </div>
        </div>
      ) : showIdle ? (
        <>
          {!taskSummary ? (
            <div className="desktop-issue-work-idle">
              <Bot size={15} aria-hidden="true" />
              {t('todo.no_one_working', '还没有人处理')}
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

      <ExecutionConfigurationNotice
        key={item.id}
        issue={item}
        translate={t}
        compact={desktopIssueLayout}
      />
      {!isCreate ? (
        <>
          <IssueLinkedTasks
            key={item.id}
            tasks={displayedTasks}
            compact={compactPanel('tasks')}
            createTaskRef={
              !desktopIssueLayout && personalTaskAction ? personalTaskActionRef : undefined
            }
            createTaskLabel={t('todo.create_personal_task', '创建任务')}
            childItems={desktopIssueLayout ? [] : executionChildItems}
            statusOptions={statusOptions}
            statusDotClasses={columnDotClasses}
            taskExecutionStates={props.taskExecutionStates}
            deviceNamesById={props.deviceNamesById}
            selectedTaskId={props.selectedTaskId}
            showCurrentTaskOnly={props.showCurrentTaskOnly}
            onCreateTask={
              (!startAction || activeTask) &&
              (canStartWork || personalTaskAction || executionTaskCount > 0)
                ? props.onCreateTask
                : undefined
            }
            linkedTaskAction={props.linkedTaskAction?.(effectiveTasks)}
            onOpenTaskConversation={props.onOpenTaskConversation}
            onOpenChildTask={props.onOpenChildTask}
            translate={t}
          />
          {desktopIssueLayout && (visibleChildren.length > 0 || addChild) ? (
            <IssueLinkedTasks
              key={`children-${item.id}`}
              compact={compactPanel('children')}
              childOnly
              tasks={EMPTY_TASKS}
              childItems={visibleChildren}
              statusOptions={statusOptions}
              statusDotClasses={columnDotClasses}
              onOpenChildTask={props.onOpenRelatedIssue ?? props.onOpenChildTask}
              onCreateTask={addChild}
              createTaskLabel={t('todo.parent_board_add_child')}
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
        </>
      ) : null}
    </div>
  )
}

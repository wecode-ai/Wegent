import type { RuntimeGoal } from '@wegent/chat-core/runtime-stream-types'
import type { BoardTask } from '@wegent/chat-core'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { RuntimeDeviceAccessNotice } from '../conversation/RuntimeDeviceAccess'
import { useRuntimeConversationSession } from '../conversation/useRuntimeConversationSession'
import { useRuntimeDeviceAccess } from '../conversation/useRuntimeDeviceAccess'
import type { CollaborationTranslate } from '../i18n'
import { BrowserTaskConversationContent } from '../issue-detail/BrowserTaskConversationContent'
import { isExecutionActive } from '../issue-detail/executionStatus'
import { standInProcessingActor } from '../issueParticipation'
import { Button as ControlButton } from '../markdown/Button'
import { isLoopItemExecutionActive } from '../my-work/model'
import type { SharedWorkspaceRuntimeApi, WorkspaceTaskBinding } from '../ports/SharedWorkspaceApi'
import type { CollaborationIssue } from '../types'
import { IssueBoardCard, type IssueBoardCardProps } from './IssueBoardCard'
import { IssueCardTaskSummary } from './IssueCardTaskSummary'
import { runtimeTaskProgress, runtimeToolActivityText } from './runtimeTaskProgress'
import { useBoardRuntimeGoals } from './useBoardRuntimeGoals'

interface BrowserBoardTask extends WorkspaceTaskBinding {
  task_id: string
  task_title: string | null
  running: boolean
}

/** Web transport adapter for the same card, progress projection and conversation as PC. */
export function BrowserIssueBoardCard({
  runtime,
  getTask,
  watch,
  taskBindings,
  item,
  focused,
  summary,
  ...props
}: Omit<
  IssueBoardCardProps<BrowserBoardTask>,
  'item' | 'progressTaskBindings' | 'renderTaskSummary'
> & {
  runtime: SharedWorkspaceRuntimeApi
  watch?(bindings: WorkspaceTaskBinding[], notify: () => void): () => void
  getTask(binding: WorkspaceTaskBinding): BoardTask | undefined
  taskBindings: WorkspaceTaskBinding[]
  item: CollaborationIssue
  focused: boolean
}) {
  const subscribe = useCallback(
    (notify: () => void) => watch?.(taskBindings, notify) ?? (() => {}),
    [taskBindings, watch]
  )
  const status = useCallback(
    () =>
      taskBindings
        .map(binding => {
          const task = getTask(binding)
          if (!task?.running) return '0'
          return standInProcessingActor(task.runtimeHandle, true) ? '2' : '1'
        })
        .join(''),
    [getTask, taskBindings]
  )
  useSyncExternalStore(subscribe, status, status)
  const bindings = taskBindings.map(binding => ({
    ...binding,
    task_id: binding.taskId,
    task_title: binding.taskTitle,
    running: Boolean(getTask(binding)?.running),
  }))
  const active = isLoopItemExecutionActive(item, isExecutionActive)
  const running = bindings.filter(binding => binding.running)
  const progress = running.length
    ? running
    : (active || item.status === 'in_review') && bindings[0]
      ? [bindings[0]]
      : []
  const current = running[0] ?? bindings[0]
  const [approached, setApproached] = useState(() => typeof IntersectionObserver === 'undefined')
  const approach = useCallback<IntersectionObserverCallback>(entries => {
    if (entries.some(entry => entry.isIntersecting)) setApproached(true)
  }, [])
  const requested =
    (approached || focused || props.previewPinned) && item.can_view_detail !== false ? progress : []
  const access = useRuntimeDeviceAccess(
    runtime,
    requested.map(binding => binding.deviceId)
  )
  const accessibleProgress = requested.filter(binding => access.get(binding.deviceId) === 'allowed')
  const goals = useBoardRuntimeGoals(
    runtime.work,
    accessibleProgress.map(binding => ({
      deviceId: binding.deviceId,
      taskId: binding.taskId,
    })),
    props.translate('todo.current_conversation_goal_load_failed')
  )
  const goal = current
    ? goals.get({ deviceId: current.deviceId, taskId: current.taskId })?.goal
    : null
  return (
    <IssueBoardCard
      {...props}
      onApproach={
        !approached && progress.length && item.can_view_detail !== false ? approach : undefined
      }
      item={{
        ...item,
        execution_state: running.length ? 'running' : item.execution_state,
        processing_actor:
          standInProcessingActor(
            current ? getTask(current)?.runtimeHandle : undefined,
            current?.running === true
          ) ?? item.processing_actor,
      }}
      goal={current && goal ? { bindingId: current.id, objective: goal.objective } : null}
      summary={
        <>
          {summary}
          {item.can_view_detail !== false &&
            requested.map(binding => {
              const status = access.get(binding.deviceId)
              return status === 'allowed' ? null : (
                <RuntimeDeviceAccessNotice
                  key={binding.id}
                  access={status}
                  error={access.error}
                  retry={access.retry}
                  translate={props.translate}
                />
              )
            })}
        </>
      }
      progressTaskBindings={accessibleProgress}
      renderTaskSummary={(binding, compact) => (
        <BrowserRuntimeTaskSummary
          key={binding.id}
          runtime={runtime}
          item={item}
          binding={binding}
          compact={compact}
          goal={goals.get({
            deviceId: binding.deviceId,
            taskId: binding.taskId,
          })}
          onRetryGoal={goals.retry}
          active={binding.running || (binding.id === bindings[0]?.id && active)}
          focused={focused}
          translate={props.translate}
        />
      )}
    />
  )
}

function BrowserRuntimeTaskSummary({
  runtime,
  item,
  binding,
  compact,
  active,
  focused,
  translate,
  goal,
  onRetryGoal,
}: {
  goal?: { goal: RuntimeGoal | null; error: string | null }
  onRetryGoal(): void
  runtime: SharedWorkspaceRuntimeApi
  item: CollaborationIssue
  binding: BrowserBoardTask
  compact: boolean
  active: boolean
  focused: boolean
  translate: CollaborationTranslate
}) {
  const address = useMemo(
    () => ({ deviceId: binding.deviceId, taskId: binding.taskId }),
    [binding.deviceId, binding.taskId]
  )
  // The compact summary remains mounted while its popup is open, preserving live status.
  return compact ? (
    <BrowserCompactTaskSummary
      runtime={runtime}
      address={address}
      item={item}
      binding={binding}
      active={active}
      focused={focused}
      translate={translate}
    />
  ) : (
    <>
      <IssueCardTaskSummary
        goal={goal?.goal?.objective}
        goalLoading={!goal}
        itemId={item.id}
        bindingId={binding.id}
        title={binding.taskTitle || binding.taskId}
        compact={false}
        activity={{ active: false, processText: null, tools: [] }}
        responsePreview={null}
        translate={translate}
        conversation={
          <BrowserTaskConversationContent
            runtime={runtime}
            address={address}
            projectId={item.cloud_project_id}
            translate={translate}
            preview
            testId={`cloud-todo-card-popup-conversation-${item.id}`}
          />
        }
      />
      {goal?.error && (
        <div role="alert" className="px-4 py-2 text-xs text-error">
          {goal.error}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`cloud-todo-card-goal-retry-${item.id}`}
            className="ml-2 underline"
            onClick={onRetryGoal}
          >
            {translate('activity.retry')}
          </ControlButton>
        </div>
      )}
    </>
  )
}

function BrowserCompactTaskSummary({
  runtime,
  address,
  item,
  binding,
  active,
  focused,
  translate,
}: {
  runtime: SharedWorkspaceRuntimeApi
  address: { deviceId: string; taskId: string }
  item: CollaborationIssue
  binding: BrowserBoardTask
  active: boolean
  focused: boolean
  translate: CollaborationTranslate
}) {
  const { state, session } = useRuntimeConversationSession(runtime, address)
  const projection = runtimeTaskProgress(state.turns, state.running ?? active)
  return (
    <>
      <IssueCardTaskSummary
        itemId={item.id}
        bindingId={binding.id}
        title={binding.taskTitle || binding.taskId}
        compact
        focused={focused}
        translate={translate}
        responsePreview={projection.responsePreview}
        activity={{
          ...projection.activity,
          tools: projection.activity.tools.map(block => ({
            id: block.id,
            text: runtimeToolActivityText(block, key => translate(`conversation.${key}`)),
            running: block.status !== 'done' && block.status !== 'error',
          })),
        }}
      />
      {state.error && (
        <div
          role="alert"
          className="px-1 text-xs text-error"
          data-testid={`cloud-todo-card-progress-error-${item.id}`}
        >
          {state.error}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`cloud-todo-card-progress-retry-${item.id}`}
            className="ml-2 underline"
            onClick={() => void session.reload()}
          >
            {translate('activity.retry')}
          </ControlButton>
        </div>
      )}
    </>
  )
}

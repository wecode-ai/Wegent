import type { TaskChangeRequestSnapshot, TaskChangeRequestTarget } from '@/api/changeRequests'
import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import { isRuntimeChatStreamDebugEnabled } from '@/stream/runtimeStreamDiagnostics'
import { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import { Tooltip } from '@/components/ui/tooltip'
import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import type { ChangeRequestMonitor } from '@/features/workbench/changeRequestMonitor'
import { useTaskChangeRequest } from '@/features/workbench/changeRequestMonitor'
import {
  autoRepairStatus,
  stoppedTaskNeedsAttention,
} from '@/features/workbench/changeRequestStatus'
import { runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type {
  ModelSelectionConfig,
  RuntimeGoal,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
} from '@/types/api'
import type { RuntimeConversationTurn } from '@/types/workbench'
import type { CollaborationIssueBadge } from '@wegent/collaboration'
import {
  createCollaborationTranslator,
  createIssueBoardCardLabels,
  IssueBoardCard,
  IssueBoardCardContent,
  IssueCardTaskSummary,
  runtimeTaskProgress,
  runtimeToolActivityText,
  standInProcessingActor,
} from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Archive, CircleCheck } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'
import { BoardRuntimeConversations } from './boardRuntimeConversations'
import type { BoardRuntimeGoalLoader } from './boardRuntimeGoal'
import { useBoardRuntimeGoal } from './boardRuntimeGoal'
import { isLoopItemExecutionActive } from './cloudMyWorkModel'
import { IssueBadges } from './IssueBadges'
import { canEditProjectSpaceIssue } from './projectSpaceSelection'
import { runtimeTaskBindingAddress } from './runtimeTaskBindingAddress'
import type { UseBoardRuntimeConversationsOptions } from './useBoardRuntimeConversations'
import { useBoardRuntimeConversations } from './useBoardRuntimeConversations'

export interface BoardCardDisplaySettings {
  showAssignee: boolean
  showPriority: boolean
  showReference?: boolean
  showTags: boolean
  showDate: boolean
}

export type BoardCardProgressDisplay = 'compact' | 'focused'

function useBoardTranslate() {
  const { i18n } = useTranslation('common')
  return createCollaborationTranslator(i18n.language.startsWith('zh') ? 'zh-CN' : 'en')
}

interface CloudTodoCardContentProps {
  statusNames?: Record<string, string>
  item: CloudLoopItem
  goalBinding?: CloudTodoBoardTaskBinding
  display: BoardCardDisplaySettings
  /** Active robot names for the current project, used when the item only
   * carries `assignee_agent_id` (local projects do not resolve the name). */
  agentNames?: Record<string, string>
}

export function CloudTodoCardContent({
  statusNames,
  item,
  goalBinding,
  display,
  agentNames,
}: CloudTodoCardContentProps) {
  const t = useBoardTranslate()
  return (
    <IssueBoardCardContent
      item={{
        ...item,
        execution_state: goalBinding?.running ? 'running' : item.execution_state,
        processing_actor:
          standInProcessingActor(
            goalBinding?.runtimeTask?.runtimeHandle,
            goalBinding?.running === true
          ) ?? item.processing_actor,
      }}
      reference={item.id}
      display={display}
      labels={{
        ...createIssueBoardCardLabels(t),
        ...(statusNames ? { statuses: statusNames } : {}),
      }}
      agentNames={agentNames}
      translate={t}
      goal={
        goalBinding?.runtimeGoal
          ? { bindingId: goalBinding.id, objective: goalBinding.runtimeGoal.objective }
          : null
      }
    />
  )
}

export interface CloudTodoBoardTaskBinding {
  id: string | number
  device_id: string
  task_id: string
  task_title: string | null
  running: boolean
  canReadNativeHistory?: boolean
  changeRequestTarget?: TaskChangeRequestTarget | null
  modelSelection?: ModelSelectionConfig | null
  executionContext?: {
    runtime?: string | null
    threadId?: string | null
    workspacePath?: string | null
    workspaceKind?: string | null
    worktreeId?: string | null
  } | null
  runtimeGoal?: RuntimeGoal | null
  runtimeGoalLoaded?: boolean
  runtimeAddress?: RuntimeTaskAddress
  runtimeTask?: RuntimeTaskSummary | null
}

interface CloudTodoBoardCardProps {
  className?: string
  metadata?: ReactNode
  childrenAction?: ReactNode
  statusNames?: Record<string, string>
  item: CloudLoopItem
  projectStore: CloudProject['project_store'] | null
  unread?: boolean
  taskBindings?: CloudTodoBoardTaskBinding[]
  onClick: () => void
  onArchive: () => void
  previewPinned?: boolean
  onPreviewPinnedChange?: (pinned: boolean) => void
  onMarkRead?: (item: CloudLoopItem) => void
  onLoadRuntimeGoal?: BoardRuntimeGoalLoader
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void> | void
  projectChatClient?: UseBoardRuntimeConversationsOptions['projectChatClient']
  getRuntimeTranscript?: UseBoardRuntimeConversationsOptions['getRuntimeTranscript']
  display: BoardCardDisplaySettings
  agentNames?: Record<string, string>
  dragDisabled?: boolean
  previewDisabled?: boolean
  issueDetailOnly?: boolean
  archiveDisabled?: boolean
  /** Menu label for the archive action; defaults to the archive wording. */
  archiveLabel?: string
  cardAction?: {
    kind: 'confirm' | 'archive'
    label: string
    testId: string
    onClick: () => void
  }
  progressDisplay?: BoardCardProgressDisplay
  changeRequestMonitor?: ChangeRequestMonitor | null
  renderBadges?: (badges: CollaborationIssueBadge[]) => ReactNode
  onContinueChangeRequestRepair?: (
    binding: CloudTodoBoardTaskBinding,
    snapshot: TaskChangeRequestSnapshot
  ) => Promise<void>
}

export function CloudTodoBoardCard({
  className,
  metadata,
  childrenAction,
  statusNames,
  item,
  projectStore,
  unread,
  taskBindings = [],
  onClick,
  onArchive,
  previewPinned,
  onPreviewPinnedChange,
  onMarkRead,
  onLoadRuntimeGoal,
  onOpenRuntimeTask,
  projectChatClient,
  getRuntimeTranscript,
  display,
  agentNames,
  dragDisabled = false,
  previewDisabled = false,
  issueDetailOnly = false,
  archiveDisabled = false,
  archiveLabel,
  cardAction,
  progressDisplay = 'compact',
  changeRequestMonitor = null,
  renderBadges,
  onContinueChangeRequestRepair,
}: CloudTodoBoardCardProps) {
  const t = useBoardTranslate()
  const editable = canEditProjectSpaceIssue(item)
  const hasActiveTask = isLoopItemExecutionActive(item)
  const taskBindingsByConversation = new Map<string, CloudTodoBoardTaskBinding>()
  for (const binding of taskBindings) {
    if (item.can_view_detail === false) break
    if (projectStore === 'backend' && binding.canReadNativeHistory !== true) continue
    const key = runtimeConversationKey({
      deviceId: binding.device_id,
      taskId: binding.task_id,
    })
    const existing = taskBindingsByConversation.get(key)
    if (!existing) {
      taskBindingsByConversation.set(key, binding)
    } else if (binding.running && !existing.running) {
      taskBindingsByConversation.set(key, { ...existing, running: true })
    }
  }
  const conversationTaskBindings = [...taskBindingsByConversation.values()]
  const [conversationSession] = useState(() => new BoardRuntimeConversations())
  const conversationOptions: UseBoardRuntimeConversationsOptions = {
    session: conversationSession,
    item,
    conversations: conversationTaskBindings.map(binding => ({
      address: boardTaskAddress(item, binding, projectStore),
      task: binding.runtimeTask,
    })),
    enabled: hasActiveTask || item.status === 'in_review',
    projectChatClient,
    getRuntimeTranscript,
  }
  const runningTaskBindings = conversationTaskBindings.filter(binding => binding.running)
  const currentTaskBinding = runningTaskBindings[0] ?? conversationTaskBindings[0]
  const changeRequestSnapshot = useTaskChangeRequest(
    changeRequestMonitor,
    currentTaskBinding?.changeRequestTarget ?? null
  )
  const showCurrentTask = Boolean(
    currentTaskBinding &&
    (currentTaskBinding.running ||
      hasActiveTask ||
      item.status === 'in_review' ||
      stoppedTaskNeedsAttention(changeRequestSnapshot?.changeRequest ?? null))
  )
  const currentGoalAddress = useMemo(
    () => (currentTaskBinding ? boardTaskAddress(item, currentTaskBinding, projectStore) : null),
    [currentTaskBinding, item, projectStore]
  )
  const currentGoal = useBoardRuntimeGoal(currentGoalAddress, onLoadRuntimeGoal, {
    enabled: showCurrentTask,
    loaded: currentTaskBinding?.runtimeGoalLoaded,
    goal: currentTaskBinding?.runtimeGoal,
  })
  const [repairingChangeRequest, setRepairingChangeRequest] = useState(false)
  const progressTaskBindings =
    runningTaskBindings.length > 0
      ? runningTaskBindings
      : showCurrentTask && currentTaskBinding
        ? [currentTaskBinding]
        : []
  const markRead = useCallback(() => onMarkRead?.(item), [onMarkRead, item])
  return (
    <IssueBoardCard
      metadata={metadata}
      item={{
        ...item,
        execution_state: runningTaskBindings.length ? 'running' : item.execution_state,
        processing_actor:
          standInProcessingActor(
            currentTaskBinding?.runtimeTask?.runtimeHandle,
            currentTaskBinding?.running === true
          ) ?? item.processing_actor,
      }}
      unread={unread}
      reference={item.id}
      display={display}
      labels={{
        ...createIssueBoardCardLabels(t),
        ...(statusNames ? { statuses: statusNames } : {}),
      }}
      agentNames={agentNames}
      translate={t}
      archiveLabel={archiveLabel}
      onArchive={editable && !archiveDisabled ? onArchive : undefined}
      previewPinned={previewPinned}
      onPreviewPinnedChange={onPreviewPinnedChange}
      previewDisabled={previewDisabled || issueDetailOnly}
      showOpenTaskAction={!issueDetailOnly}
      onMarkRead={onMarkRead ? markRead : undefined}
      progressTaskBindings={progressTaskBindings}
      goal={
        currentTaskBinding && currentGoal.goal
          ? {
              bindingId: currentTaskBinding.id,
              objective: currentGoal.goal.objective,
            }
          : null
      }
      dragEnabled={editable && !dragDisabled}
      cardClassName={cn('group/cloud-todo-card', className)}
      onOpen={onClick}
      summary={
        item.can_view_detail !== false && item.badges?.length ? (
          renderBadges ? (
            renderBadges(item.badges)
          ) : (
            <IssueBadges
              badges={item.badges}
              compact
              testId={`cloud-todo-card-badges-${item.id}`}
            />
          )
        ) : null
      }
      childrenAction={
        <>
          {childrenAction}
          {cardAction ? (
            <span className="absolute right-2 top-2 z-20">
              <Tooltip label={cardAction.label} side="bottom" align="end">
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={cardAction.testId}
                  aria-label={cardAction.label}
                  onClick={event => {
                    event.stopPropagation()
                    cardAction.onClick()
                  }}
                  className={
                    cardAction.kind === 'archive'
                      ? 'flex h-7 w-7 items-center justify-center rounded-md bg-background/90 text-text-muted opacity-0 shadow-sm transition hover:bg-muted hover:text-destructive focus:opacity-100 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/30 group-hover/cloud-todo-card:opacity-100 wework:hover:text-red-600'
                      : 'flex h-7 w-7 items-center justify-center rounded-md bg-background/90 text-text-muted opacity-0 shadow-sm transition hover:bg-muted hover:text-text-primary focus:opacity-100 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/30 group-hover/cloud-todo-card:opacity-100'
                  }
                >
                  {cardAction.kind === 'archive' ? (
                    <Archive className="h-3.5 w-3.5" />
                  ) : (
                    <CircleCheck className="h-3.5 w-3.5" />
                  )}
                </ControlButton>
              </Tooltip>
            </span>
          ) : undefined}
        </>
      }
      renderTaskSummary={(binding, compact) => (
        <RuntimeTaskProgressSummary
          key={binding.id}
          item={item}
          projectStore={projectStore}
          binding={binding}
          compact={compact}
          conversationOptions={conversationOptions}
          progressDisplay={progressDisplay}
          active={binding.running || (binding.id === currentTaskBinding?.id && hasActiveTask)}
          changeRequestSnapshot={
            compact && binding.id === currentTaskBinding?.id ? changeRequestSnapshot : null
          }
          repairingChangeRequest={compact && repairingChangeRequest}
          onContinueChangeRequestRepair={
            compact &&
            binding.id === currentTaskBinding?.id &&
            changeRequestSnapshot?.changeRequest &&
            autoRepairStatus(changeRequestSnapshot.changeRequest) &&
            onContinueChangeRequestRepair
              ? async () => {
                  setRepairingChangeRequest(true)
                  try {
                    await onContinueChangeRequestRepair(binding, changeRequestSnapshot)
                  } finally {
                    setRepairingChangeRequest(false)
                  }
                }
              : undefined
          }
          onLoadRuntimeGoal={onLoadRuntimeGoal}
          onOpenRuntimeTask={onOpenRuntimeTask}
        />
      )}
    />
  )
}

function boardTaskAddress(
  item: CloudLoopItem,
  binding: CloudTodoBoardTaskBinding,
  projectStore: CloudProject['project_store'] | null
): RuntimeTaskAddress {
  const address = { ...runtimeTaskBindingAddress(binding), ...binding.runtimeAddress }
  return {
    ...address,
    ...(binding.modelSelection
      ? { runtimeHandle: { ...address.runtimeHandle, modelSelection: binding.modelSelection } }
      : {}),
    ...(projectStore === 'backend'
      ? {
          projectSession: address.projectSession ?? {
            projectId: String(item.cloud_project_id),
            issueId: String(item.id),
          },
        }
      : {}),
  }
}

function RuntimeTaskProgressSummary({
  item,
  projectStore,
  binding,
  compact,
  progressDisplay = 'compact',
  conversationOptions,
  active,
  changeRequestSnapshot,
  repairingChangeRequest,
  onContinueChangeRequestRepair,
  onLoadRuntimeGoal,
  onOpenRuntimeTask,
}: {
  item: CloudLoopItem
  projectStore: CloudProject['project_store'] | null
  binding: CloudTodoBoardTaskBinding
  compact: boolean
  progressDisplay?: BoardCardProgressDisplay
  conversationOptions: UseBoardRuntimeConversationsOptions
  active: boolean
  changeRequestSnapshot: TaskChangeRequestSnapshot | null
  repairingChangeRequest: boolean
  onContinueChangeRequestRepair?: () => Promise<void>
  onLoadRuntimeGoal?: BoardRuntimeGoalLoader
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void> | void
}) {
  const t = useBoardTranslate()
  const { t: toolTranslate } = useTranslation('chat')
  const taskAddress = useMemo<RuntimeTaskAddress>(
    () => boardTaskAddress(item, binding, projectStore),
    [binding, item, projectStore]
  )
  const runtimeGoal = useBoardRuntimeGoal(taskAddress, onLoadRuntimeGoal, {
    loaded: binding.runtimeGoalLoaded,
    goal: binding.runtimeGoal,
  })
  const { t: goalTranslate } = useTranslation('common')
  const recordTurns = useCallback(
    (turns: RuntimeConversationTurn[]) => recordBoardRuntimeProjection(taskAddress, active, turns),
    [active, taskAddress]
  )
  const turns = useBoardRuntimeConversations({
    ...conversationOptions,
    observeProgress: active,
    observedAddress: compact ? taskAddress : null,
    onTurns: recordTurns,
  })
  const { activity, responsePreview } = useMemo(
    () => runtimeTaskProgress(turns, active),
    [active, turns]
  )
  const taskTitle = binding.task_title || binding.task_id
  const showCompactChangeRequest = compact && Boolean(changeRequestSnapshot?.changeRequest)

  return (
    <IssueCardTaskSummary
      itemId={item.id}
      bindingId={binding.id}
      title={taskTitle}
      compact={compact}
      focused={progressDisplay === 'focused'}
      goal={runtimeGoal.goal?.objective}
      goalLoading={runtimeGoal.loading}
      translate={t}
      activity={{
        ...activity,
        tools: activity.tools.map(block => ({
          id: block.id,
          text: runtimeToolActivityText(block, toolTranslate),
          running: block.status !== 'done' && block.status !== 'error',
        })),
      }}
      responsePreview={responsePreview}
      reserveTrailingAction={showCompactChangeRequest}
      hideTaskIcon={Boolean(changeRequestSnapshot?.changeRequest)}
      status={
        <>
          <DshContributionSlotSurface
            attachedClassName="contents"
            props={{
              binding,
              compact,
              itemId: item.id,
              onContinueRepair: onContinueChangeRequestRepair,
              repairing: repairingChangeRequest,
              snapshot: changeRequestSnapshot,
            }}
            slot={WEWORK_DSH_SLOTS.boardCardStatus}
          />
          {!compact && runtimeGoal.failed && (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-2 text-xs text-destructive"
            >
              <span>{goalTranslate('todo.current_conversation_goal_failed')}</span>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`cloud-todo-card-goal-retry-${item.id}-${binding.id}`}
                className="shrink-0 rounded-md px-2 py-1 hover:bg-muted"
                onClick={event => {
                  event.stopPropagation()
                  void runtimeGoal.retry()
                }}
              >
                {goalTranslate('workbench.retry')}
              </ControlButton>
            </div>
          )}
        </>
      }
      conversation={
        !compact ? (
          <TemporaryChatPanel
            key={`${taskAddress.deviceId}:${taskAddress.taskId}`}
            currentProject={null}
            source={taskAddress}
            instanceId={`cloud-todo-card:${item.id}:${binding.id}`}
            testId={`cloud-todo-card-popup-conversation-${item.id}`}
            initialAddress={taskAddress}
            runtimeContext={{ cloudProjectId: String(item.cloud_project_id) }}
            sendEphemeral={false}
            readOnly
            collapseComposerWhenIdle
            initialScrollPosition="latest"
            emptyStateText={t('todo.task_progress_empty', '暂无任务进展详情')}
            placeholder={t('workbench.task_activity_inline_placeholder')}
            onOpenRuntimeTask={onOpenRuntimeTask}
          />
        ) : null
      }
    />
  )
}

function recordBoardRuntimeProjection(
  address: RuntimeTaskAddress,
  active: boolean,
  turns: RuntimeConversationTurn[]
) {
  if (!isRuntimeChatStreamDebugEnabled()) return
  const projection = runtimeTaskProgress(turns, active)
  console.debug('[Wework project board] runtime progress projection', {
    deviceId: address.deviceId,
    taskId: address.taskId,
    active,
    turns: turns.map(turn => ({
      id: turn.id,
      status: turn.status,
      items: turn.items.length,
      itemOrder: turn.items.map(item => ({
        id: item.id,
        type: item.type,
        ...(item.type === 'block'
          ? {
              blockType: item.block.type,
              blockStatus: item.block.status,
              contentLength: 'content' in item.block ? item.block.content?.length : undefined,
            }
          : {}),
      })),
    })),
    activityActive: projection.activity.active,
    processTextLength: projection.activity.processText.length,
  })
}

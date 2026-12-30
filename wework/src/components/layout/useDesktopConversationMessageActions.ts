import { useMemo, type ComponentProps, type RefObject } from 'react'
import type { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import type { TaskIssueShareHandle } from '@/features/todo/TaskIssueShare'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import { formatOperationError } from '@/lib/operation-error'
import { runtimeTaskForkModelOptions } from './desktopWorkbenchMainHelpers'
import type { DesktopWorkbenchPaneRenderModel } from './desktopWorkbenchPaneChrome'
import { runtimeTaskLoadAddressKey } from './workbenchPaneSessionHelpers'

type MessageActions = Pick<
  ComponentProps<typeof ScrollableMessageArea>,
  | 'onContinueInNewConversation'
  | 'onRetryFailedMessage'
  | 'onSwitchModelForFailedMessage'
  | 'onLoadFileChangesDiff'
  | 'onRevertFileChanges'
  | 'onOpenFileChangesReview'
  | 'onForkMessage'
  | 'onShareSelectionAsIssue'
>

function bindFileChangesAction<TResult>(
  action: (
    ...args: Parameters<DesktopWorkbenchPaneRenderModel['paneContext']['loadTurnFileChangesDiff']>
  ) => TResult,
  transcript: DesktopWorkbenchPaneRenderModel['paneContext']['paneSession']['transcript'],
  task: DesktopWorkbenchPaneRenderModel['paneContext']['currentRuntimeTask']
) {
  return (
    ...[subtaskId, fileChanges]: Parameters<NonNullable<MessageActions['onLoadFileChangesDiff']>>
  ) => action(subtaskId, transcript.getSnapshot().messages, fileChanges, task)
}

export function useDesktopConversationMessageActions(
  model: DesktopWorkbenchPaneRenderModel,
  issueShareRef: RefObject<TaskIssueShareHandle | null>,
  selectionSharingMounted: boolean
): MessageActions {
  const {
    currentRuntimeProvider,
    setHasPreviousTurnReview,
    setModelSelectorOpenSignal,
    paneContext: {
      currentRuntimeTask,
      currentRuntimeConversationSource,
      runtimeTaskWorkspacePath,
      workbenchTitle,
      issueExecutionReadOnly,
      startNewChat,
      loadTurnFileChangesDiff,
      revertTurnFileChanges,
      forkCurrentRuntimeTask,
      t,
    },
    panelResources: { previousTurnReviewRef, pendingModelRetryRef },
    fileActions: { openReviewFromDiffLoader },
  } = model
  const { scopeKey, transcript, retryFailedMessage, clearError, setError } =
    model.paneContext.paneSession
  const { getSelectedModel, getSelectedModelOptions, selectedModel, selectedModelOptions } =
    model.paneContext.paneModelChat
  // Both ordinary retry actions send a follow-up. Only handoff recovery can
  // open the unbound segment with the original input and conversation context.
  const canRetryMessage = !issueExecutionReadOnly && !model.recoverableHandoffSegment
  const runtimeTaskTitle = model.paneContext.runtimeTaskSummary?.title
  const taskKey = currentRuntimeTask ? runtimeTaskLoadAddressKey(currentRuntimeTask) : null
  const sourceKey = currentRuntimeConversationSource
    ? runtimeTaskLoadAddressKey(currentRuntimeConversationSource)
    : null
  const owner = useMemo(
    () => ({ transcript, scopeKey, taskKey, sourceKey }),
    [transcript, scopeKey, taskKey, sourceKey]
  )

  const continueInNewConversation = useStableEvent(() => {
    if (!currentRuntimeTask) return
    const reference = createConversationMentionReference(
      runtimeTaskTitle ?? workbenchTitle ?? currentRuntimeTask.taskId,
      currentRuntimeConversationSource ?? currentRuntimeTask
    )
    startNewChat({ initialInput: `${reference} ` })
  }, owner)
  const retry = useStableEvent<
    Parameters<NonNullable<MessageActions['onRetryFailedMessage']>>,
    void
  >(message => {
    void retryFailedMessage(message)
  }, owner)
  const switchModel = useStableEvent<
    Parameters<NonNullable<MessageActions['onSwitchModelForFailedMessage']>>,
    void
  >(message => {
    pendingModelRetryRef.current = message
    setModelSelectorOpenSignal(signal => signal + 1)
  }, owner)
  const loadDiff = useStableEvent(
    bindFileChangesAction(loadTurnFileChangesDiff, transcript, currentRuntimeTask),
    owner
  )
  const revert = useStableEvent(
    bindFileChangesAction(revertTurnFileChanges, transcript, currentRuntimeTask),
    owner
  )
  const openReview = useStableEvent<
    Parameters<NonNullable<MessageActions['onOpenFileChangesReview']>>,
    void
  >(({ subtaskId, loadDiff, reviewTitle, defaultFileTreeVisible, focusFilePath }) => {
    previousTurnReviewRef.current = {
      loadDiff,
      defaultFileTreeVisible,
      sourceSubtaskId: subtaskId,
    }
    setHasPreviousTurnReview(true)
    void openReviewFromDiffLoader(loadDiff, {
      reviewTitle,
      reviewMode: 'previous-turn',
      defaultFileTreeVisible,
      focusFilePath,
      sourceSubtaskId: subtaskId,
    })
  }, owner)
  const fork = useStableEvent<
    Parameters<NonNullable<MessageActions['onForkMessage']>>,
    Promise<void>
  >(async message => {
    const workspacePath = currentRuntimeTask?.workspacePath || runtimeTaskWorkspacePath
    if (!currentRuntimeTask || !message.turnId || !workspacePath) return
    clearError()
    try {
      await forkCurrentRuntimeTask(
        { deviceId: currentRuntimeTask.deviceId, workspacePath },
        {
          source: currentRuntimeConversationSource ?? currentRuntimeTask,
          lastTurnId: message.turnId,
          ...runtimeTaskForkModelOptions({
            getSelectedModel,
            getSelectedModelOptions,
            selectedModel,
            selectedModelOptions,
          }),
        }
      )
    } catch (error) {
      setError(formatOperationError(error, t('workbench.task_fork_failed')))
    }
  }, owner)
  const shareSelection = useStableEvent<
    Parameters<NonNullable<MessageActions['onShareSelectionAsIssue']>>,
    void
  >((text, context) => issueShareRef.current?.openSelection(text, context), owner)

  return {
    onContinueInNewConversation:
      !issueExecutionReadOnly && currentRuntimeTask ? continueInNewConversation : undefined,
    onRetryFailedMessage: canRetryMessage ? retry : undefined,
    onSwitchModelForFailedMessage: canRetryMessage ? switchModel : undefined,
    onLoadFileChangesDiff: loadDiff,
    onRevertFileChanges: issueExecutionReadOnly ? undefined : revert,
    onOpenFileChangesReview: openReview,
    onForkMessage:
      !issueExecutionReadOnly &&
      currentRuntimeProvider.capabilities.supportsTaskFork &&
      currentRuntimeTask &&
      (currentRuntimeTask.workspacePath || runtimeTaskWorkspacePath)
        ? fork
        : undefined,
    onShareSelectionAsIssue: selectionSharingMounted ? shareSelection : undefined,
  }
}

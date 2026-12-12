import { useMemo, type ComponentProps, type RefObject } from 'react'
import type { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import type { TaskIssueShareHandle } from '@/features/todo/TaskIssueShare'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import type { RuntimeTaskForkRequest } from '@/types/api'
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
    ...args: Parameters<DesktopWorkbenchPaneRenderModel['loadTurnFileChangesDiff']>
  ) => TResult,
  transcript: DesktopWorkbenchPaneRenderModel['paneSession']['transcript'],
  task: DesktopWorkbenchPaneRenderModel['currentRuntimeTask']
) {
  return (
    ...[subtaskId, fileChanges]: Parameters<NonNullable<MessageActions['onLoadFileChangesDiff']>>
  ) => action(subtaskId, transcript.getSnapshot().messages, fileChanges, task)
}

export function useDesktopConversationMessageActions(
  model: DesktopWorkbenchPaneRenderModel,
  issueShareRef: RefObject<TaskIssueShareHandle | null>,
  selectionSharingMounted: boolean,
  forkTurn: (request: RuntimeTaskForkRequest, replyPreview?: string) => Promise<void>
): MessageActions {
  const {
    currentRuntimeTask,
    currentRuntimeConversationSource,
    runtimeTaskWorkspacePath,
    workbenchTitle,
    issueExecutionReadOnly,
    currentRuntimeUsesCodex,
    startNewChat,
    loadTurnFileChangesDiff,
    revertTurnFileChanges,
    previousTurnReviewRef,
    setHasPreviousTurnReview,
    openReviewFromDiffLoader,
    pendingModelRetryRef,
    setModelSelectorOpenSignal,
  } = model
  const { scopeKey, transcript, retryFailedMessage, clearError } = model.paneSession
  const { getSelectedModel, getSelectedModelOptions, selectedModel, selectedModelOptions } =
    model.paneModelChat
  const runtimeTaskTitle = model.runtimeTaskSummary?.title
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
    const replyPreview = message.content.slice(0, 120).replace(/\s+/g, ' ').trim()
    await forkTurn(
      {
        target: { deviceId: currentRuntimeTask.deviceId, workspacePath },
        source: currentRuntimeConversationSource ?? currentRuntimeTask,
        lastTurnId: message.turnId,
        ...runtimeTaskForkModelOptions({
          getSelectedModel,
          getSelectedModelOptions,
          selectedModel,
          selectedModelOptions,
        }),
      },
      replyPreview && message.content.length > 120 ? `${replyPreview}…` : replyPreview
    )
  }, owner)
  const shareSelection = useStableEvent<
    Parameters<NonNullable<MessageActions['onShareSelectionAsIssue']>>,
    void
  >((text, context) => issueShareRef.current?.openSelection(text, context), owner)

  return {
    onContinueInNewConversation:
      !issueExecutionReadOnly && currentRuntimeTask ? continueInNewConversation : undefined,
    onRetryFailedMessage: issueExecutionReadOnly ? undefined : retry,
    onSwitchModelForFailedMessage: issueExecutionReadOnly ? undefined : switchModel,
    onLoadFileChangesDiff: loadDiff,
    onRevertFileChanges: issueExecutionReadOnly ? undefined : revert,
    onOpenFileChangesReview: openReview,
    onForkMessage:
      !issueExecutionReadOnly &&
      currentRuntimeUsesCodex &&
      currentRuntimeTask &&
      (currentRuntimeTask.workspacePath || runtimeTaskWorkspacePath)
        ? fork
        : undefined,
    onShareSelectionAsIssue: selectionSharingMounted ? shareSelection : undefined,
  }
}

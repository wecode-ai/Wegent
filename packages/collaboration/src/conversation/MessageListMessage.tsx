import {
  memo,
  use,
  useCallback,
  useMemo,
  useSyncExternalStore,
  type ContextType,
  type ComponentProps,
  type Dispatch,
  type SetStateAction,
} from 'react'
import type {
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { AssistantRow, BatchedAssistantMessageContext } from './AssistantMessage'
import { isOversizedAtomicMarkdownChunk } from '../markdown/assistantMarkdownWindowing'
import { getAssistantContentPresentation } from './assistantMessagePresentation'
import { UserMessage } from './UserMessage'
import type { MessageListProps } from './MessageList'

type MessageListMessageProps = Pick<
  MessageListProps,
  | 'userMessageServices'
  | 'showProcessingStatus'
  | 'renderVisualization'
  | 'conversationKey'
  | 'onBeforeUserMessageToggle'
  | 'onOpenWorkspaceFile'
  | 'onOpenLocalSkillFile'
  | 'onEditLastUserMessage'
  | 'onContinueInNewConversation'
  | 'onRetryFailedMessage'
  | 'onSwitchModelForFailedMessage'
  | 'onLoadFileChangesDiff'
  | 'onRevertFileChanges'
  | 'onOpenFileChangesReview'
  | 'fileChangesDiffPreviewDisabledSubtaskId'
  | 'onRequestUserInputSubmit'
  | 'onRequestUserInputIgnore'
  | 'onOpenAssistantPlan'
  | 'onOpenSubagent'
  | 'hideRequestUserInputBlocks'
  | 'hiddenRequestUserInputIds'
  | 'onForkMessage'
> & {
  devices: NonNullable<MessageListProps['devices']>
  message: WorkbenchMessage
  runtimeTurn?: RuntimeConversationTurn
  forceExpanded: boolean
  isActiveTurn: boolean
  isHistoricalTurn: boolean
  replyQuestions: ComponentProps<typeof UserMessage>['replyQuestions']
  editable: boolean
  editing: boolean
  editSubmitting: boolean
  setEditingMessageId: Dispatch<SetStateAction<string | null>>
  setSubmittingEditMessageId: Dispatch<SetStateAction<string | null>>
}

// The transcript retains a layout row across text-only batches. Limit extra
// projection work to a single bounded text item without a timeline or gallery.
function plainProse(message: WorkbenchMessage) {
  const items = message.runtimeDisplayItems
  if (
    message.status !== 'streaming' ||
    message.blocks?.length ||
    (items?.length && (items.length !== 1 || items[0].type !== 'assistant_text')) ||
    isOversizedAtomicMarkdownChunk(message.content) ||
    message.content.includes('![')
  )
    return
  const { content } = getAssistantContentPresentation(message)
  return content.trim() && !content.includes('![') ? content : undefined
}

type MessageBatch = NonNullable<ContextType<typeof BatchedAssistantMessageContext>>
const emptyBatch = () => null

// Both readers share the projection for a published snapshot. Only Markdown needs a
// new value while the last assistant item grows without changing the row structure.
function selectMessageBatch(
  batch: MessageBatch,
  row: WorkbenchMessage,
  rowTurn: RuntimeConversationTurn | undefined,
  historical: boolean
) {
  const retained = !historical && plainProse(row)
  let previous: ReturnType<MessageBatch['getSnapshot']> | undefined
  let content: string | undefined
  const read = (): ReturnType<MessageBatch['getSnapshot']> | 'prose' | null => {
    const snapshot = batch.getSnapshot()
    const latest = snapshot.messages.at(-1)
    if (latest?.id !== row.id) return null
    // The original message may carry a newer turn even before any prose arrives.
    if (latest === row && rowTurn) {
      const turn = snapshot.turns.at(-1)
      if (turn?.id === rowTurn.id && turn !== rowTurn) return snapshot
    }
    if (snapshot !== previous) {
      previous = snapshot
      content =
        retained &&
        latest.runtimeStatus === row.runtimeStatus &&
        latest.fileChanges === row.fileChanges &&
        latest.source?.source === row.source?.source &&
        latest.runtimeDisplayItems?.[0]?.id === row.runtimeDisplayItems?.[0]?.id &&
        latest.content.startsWith(row.content)
          ? latest === row
            ? retained
            : plainProse(latest)
          : undefined
    }
    return content === undefined ? snapshot : 'prose'
  }
  return {
    read,
    prose: {
      subscribe: batch.subscribe,
      getSnapshot: () => (read() === 'prose' ? content : undefined),
    },
  }
}

// Virtual coordinates change independently of message content. Keep scroll commits
// outside the body while retaining React's default comparison of every input.
export const MessageListMessage = memo(function MessageListMessage({
  message: row,
  runtimeTurn: rowTurn,
  forceExpanded,
  isActiveTurn,
  isHistoricalTurn,
  userMessageServices,
  renderVisualization,
  showProcessingStatus,
  conversationKey,
  devices,
  replyQuestions,
  editable,
  editing,
  editSubmitting,
  setEditingMessageId,
  setSubmittingEditMessageId,
  onBeforeUserMessageToggle,
  onOpenWorkspaceFile,
  onOpenLocalSkillFile,
  onEditLastUserMessage,
  onContinueInNewConversation,
  onRetryFailedMessage,
  onSwitchModelForFailedMessage,
  onLoadFileChangesDiff,
  onRevertFileChanges,
  onOpenFileChangesReview,
  fileChangesDiffPreviewDisabledSubtaskId,
  onRequestUserInputSubmit,
  onRequestUserInputIgnore,
  onOpenAssistantPlan,
  onOpenSubagent,
  hideRequestUserInputBlocks,
  hiddenRequestUserInputIds,
  onForkMessage,
}: MessageListMessageProps) {
  // Only the live row follows text deltas. Preserve any answers projected onto its tools.
  const batch = isActiveTurn ? use(BatchedAssistantMessageContext) : null
  const selection = useMemo(
    () => (batch ? selectMessageBatch(batch, row, rowTurn, isHistoricalTurn) : undefined),
    [batch, row, rowTurn, isHistoricalTurn]
  )
  const read = selection?.read ?? emptyBatch
  const snapshot = useSyncExternalStore(batch?.subscribe ?? subscribeIdleResource, read, read)
  const prose = snapshot === 'prose' ? selection?.prose : undefined
  const live = snapshot && snapshot !== 'prose' ? snapshot : null
  const latest = live?.messages.at(-1) ?? row
  const message = latest.blocks === row.blocks ? latest : { ...latest, blocks: row.blocks }
  const turn = live?.turns.at(-1)
  const runtimeTurn = rowTurn && turn?.id === rowTurn.id ? turn : rowTurn
  const fork = useCallback(() => onForkMessage?.(message), [onForkMessage, message])
  return message.role === 'user' ? (
    <UserMessage
      services={userMessageServices}
      message={message}
      forceExpanded={forceExpanded}
      replyQuestions={replyQuestions}
      onBeforeToggle={onBeforeUserMessageToggle}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenLocalSkillFile={onOpenLocalSkillFile}
      editable={editable}
      editing={editing}
      editSubmitting={editSubmitting}
      onStartEdit={() => setEditingMessageId(message.id)}
      onCancelEdit={() => setEditingMessageId(null)}
      onSubmitEdit={async (content) => {
        if (!onEditLastUserMessage) return false
        setSubmittingEditMessageId(message.id)
        try {
          const result = await onEditLastUserMessage(message, content)
          if (result !== false) setEditingMessageId(null)
          return result
        } finally {
          setSubmittingEditMessageId((current) => (current === message.id ? null : current))
        }
      }}
    />
  ) : (
    <AssistantRow
      prose={prose}
      textBatched={Boolean(snapshot)}
      showProcessingStatus={showProcessingStatus}
      forceExpanded={forceExpanded}
      imageServices={userMessageServices.images}
      renderVisualization={renderVisualization}
      message={message}
      runtimeTurn={runtimeTurn}
      conversationKey={conversationKey}
      isActiveTurn={isActiveTurn}
      isHistoricalTurn={isHistoricalTurn}
      devices={devices}
      onContinueInNewConversation={onContinueInNewConversation}
      onRetryFailedMessage={onRetryFailedMessage}
      onSwitchModelForFailedMessage={onSwitchModelForFailedMessage}
      onLoadFileChangesDiff={onLoadFileChangesDiff}
      onRevertFileChanges={onRevertFileChanges}
      onOpenFileChangesReview={onOpenFileChangesReview}
      fileChangesDiffPreviewDisabledSubtaskId={fileChangesDiffPreviewDisabledSubtaskId}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onRequestUserInputSubmit={onRequestUserInputSubmit}
      onRequestUserInputIgnore={onRequestUserInputIgnore}
      onOpenAssistantPlan={onOpenAssistantPlan}
      onOpenSubagent={onOpenSubagent}
      hideRequestUserInputBlocks={hideRequestUserInputBlocks}
      hiddenRequestUserInputIds={hiddenRequestUserInputIds}
      onFork={onForkMessage && message.turnId ? fork : undefined}
    />
  )
})

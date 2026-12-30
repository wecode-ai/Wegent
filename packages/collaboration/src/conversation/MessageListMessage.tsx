import {
  memo,
  use,
  useCallback,
  useMemo,
  useSyncExternalStore,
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

const emptyBatch = () => null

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
  const read = batch?.getSnapshot ?? emptyBatch
  const snapshot = useSyncExternalStore(batch?.subscribe ?? subscribeIdleResource, read, read)
  const tail = snapshot?.messages.at(-1)
  const live = tail?.id === row.id ? tail : null
  const turn = live && snapshot?.turns.at(-1)
  const latest = live ?? row
  const batched = Boolean(live) && !isHistoricalTurn
  const retained = useMemo(() => (batched ? plainProse(row) : undefined), [batched, row])
  const prose =
    retained &&
    latest !== row &&
    latest.runtimeStatus === row.runtimeStatus &&
    latest.fileChanges === row.fileChanges &&
    latest.source?.source === row.source?.source &&
    latest.runtimeDisplayItems?.[0]?.id === row.runtimeDisplayItems?.[0]?.id &&
    latest.content.startsWith(row.content)
      ? plainProse(latest)
      : undefined
  const message =
    prose !== undefined
      ? row
      : latest.blocks === row.blocks
        ? latest
        : { ...latest, blocks: row.blocks }
  const runtimeTurn = prose === undefined && rowTurn && turn?.id === rowTurn.id ? turn : rowTurn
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
      onSubmitEdit={async content => {
        if (!onEditLastUserMessage) return false
        setSubmittingEditMessageId(message.id)
        try {
          const result = await onEditLastUserMessage(message, content)
          if (result !== false) setEditingMessageId(null)
          return result
        } finally {
          setSubmittingEditMessageId(current => (current === message.id ? null : current))
        }
      }}
    />
  ) : (
    <AssistantRow
      prose={prose}
      textBatched={Boolean(live)}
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

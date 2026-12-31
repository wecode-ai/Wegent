import type { OpenSubagent } from './blocks/subagentPresentation'
import type { UserMessageServices } from './UserMessage'
import { recordComponentRenderDiagnostic } from './conversationDiagnostics'
import type { RenderMessageVisualization } from './AssistantMessage'
import { MessageListMessage } from './MessageListMessage'
import {
  createLastHistoryIndex,
  findHistoryTurn,
  indexRuntimeHistorySnapshot,
} from '@wegent/chat-core/runtime-conversation-turns'
import { createActivityResults, type ActivityResultGroup } from './activityResults'
import { indexMessageRows, rowAt, sameGeometry } from './messageRowIndex'
import { lastUserMessageIndex } from './conversationScrollGeometry'
import { composerActionFor, MainComposerActionContext } from './mainComposerAction'
import { findMessageIndex, messageScrollState, visibleMessageHistory } from './messageHistory'
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useDocumentEvent, useWindowEvent, useElementTypography } from '../dom-events'
import {
  createMessageTextSelectionState,
  type ConversationShareSelectionContext,
  type MessageTextSelection,
} from './messageTextSelectionState'
import { createMessageListViewportPort } from './messageListViewportPort'
import { defaultRangeExtractor, type Range as VirtualRange } from '@tanstack/react-virtual'
import type { CSSProperties, ReactNode, RefCallback, RefObject } from 'react'
import type { RequestUserInputResponse, TurnFileChangesSummary } from '@wegent/chat-core/runtime'
import {
  isFailedClaudeEdit,
  type RuntimeConversationTurn,
  type WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import type { MarkdownFileOpenOptions as WorkspaceFileOpenOptions } from '../markdown/MarkdownServices'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { AssistantThinkingIndicator } from './AssistantThinkingIndicator'
import type { RequestUserInputPayload } from './RequestUserInputCard'
import { projectAsyncQuestionReplies } from '@wegent/chat-core/runtime-user-input'
import {
  getMessagePretextIntrinsicHeight,
  readMessageLayoutTypography,
  messageLayoutTypographyFromStyles,
  MESSAGE_LAYOUT_CSS_PROPERTIES,
  getMessageFontMetricsRevision,
} from './messagePretextLayout'
import type { AssistantPlanOpenRequest } from './AssistantPlanCard'
import { getConversationVirtualMeasurements } from './conversationViewportCache'
import { runtimeTranscriptGapBetween } from './RuntimeTranscriptGapMarker'
import type {
  ConversationLayoutChangeReason,
  RuntimeTranscriptRange,
} from './scrollableMessageTypes'
import { SelectionActionsPopover } from './SelectionActionsPopover'
import {
  useConversationVirtualizer,
  type ConversationVirtualizer,
} from './useConversationVirtualizer'
import { ConversationMeasurements } from './conversationMeasurements'
import { useMessageRowMeasure, useMessageRowMeasurements } from './useMessageRowMeasurements'
import {
  createMarkdownWindowingScope,
  MarkdownWindowingContext,
  MarkdownWindowingDisabledContext,
} from '../markdown/MarkdownWindowingScope'

export interface MessageListProps {
  showProcessingStatus?: boolean
  userMessageServices: UserMessageServices
  virtualize?: boolean
  useContentVisibility?: boolean
  onVirtualMeasurement?: (details: VirtualMessageMeasurement) => void
  renderVisualization?: RenderMessageVisualization
  messages: WorkbenchMessage[]
  turns?: RuntimeConversationTurn[]
  scrollElementRef?: RefObject<HTMLDivElement | null>
  scrollTailHeight?: number
  initialDistanceFromBottomPx?: number
  onBeforeUserMessageToggle?: () => void
  onVirtualLayoutChange?: (reason?: ConversationLayoutChangeReason) => void
  layoutRevision?: string
  className?: string
  conversationKey?: string | number | null
  isWaitingForAssistant?: boolean
  waitingIndicatorStyle?: 'dots'
  animatedUserMessage?: { id: string; ref: RefCallback<HTMLElement> }
  disableContentVisibility?: boolean
  forceVirtualMessageId?: string | null
  searchMessageId?: string
  devices?: Array<{ device_id: string; status: string }>
  onContinueInNewConversation?: () => void
  onRetryFailedMessage?: (message: WorkbenchMessage) => void
  onSwitchModelForFailedMessage?: (message: WorkbenchMessage) => void
  onLoadFileChangesDiff?: (
    subtaskId: string,
    fileChanges?: TurnFileChangesSummary
  ) => Promise<string>
  onRevertFileChanges?: (
    subtaskId: string,
    fileChanges?: TurnFileChangesSummary
  ) => Promise<TurnFileChangesSummary>
  onOpenFileChangesReview?: (request: {
    subtaskId: string
    loadDiff: () => Promise<string>
    reviewTitle?: string
    defaultFileTreeVisible?: boolean
    focusFilePath?: string
  }) => void
  fileChangesDiffPreviewDisabledSubtaskId?: string | null
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onOpenLocalSkillFile?: (path: string) => void
  onRequestUserInputSubmit?: (response: RequestUserInputResponse) => void
  onRequestUserInputIgnore?: (payload: RequestUserInputPayload) => void
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
  onOpenSubagent?: OpenSubagent
  onEditLastUserMessage?: (
    message: WorkbenchMessage,
    content: string
  ) => Promise<boolean | void> | boolean | void
  canEditLastUserMessage?: boolean | ((message: WorkbenchMessage) => boolean)
  onForkMessage?: (message: WorkbenchMessage) => Promise<void> | void
  hideRequestUserInputBlocks?: boolean
  hiddenRequestUserInputIds?: ReadonlySet<string>
  onShareSelectionAsIssue?: (text: string, context: ConversationShareSelectionContext) => void
  onAddSelectionToConversation?: (text: string) => void
  onAskSelectionInSidebar?: (text: string) => void
  onFillSelectionToAnswer?: (text: string) => void
  virtualScrollAdjustmentEnabled?: boolean
  virtualAnchor?: 'start' | 'end'
  virtualAnchorToEnd?: boolean
  virtualizerRef?: RefObject<ConversationVirtualizer | null>
  onVirtualScrollAdjustment?: (delta: number) => void
  hasReaderAnchor?: () => boolean
  onNativeScrollRange?: () => void
  loadedTranscriptRanges?: RuntimeTranscriptRange[]
  timelineItem?: { createdAt: string; content: ReactNode }
  renderActivityResult?: (
    message: WorkbenchMessage,
    activity: WorkbenchMessage,
    original: ReactNode,
    group: ActivityResultGroup
  ) => ReactNode
  renderGapAfterMessage?: (
    message: WorkbenchMessage,
    nextMessage: WorkbenchMessage | undefined
  ) => ReactNode
}

const EMPTY_TURNS: RuntimeConversationTurn[] = []
const lastAssistant = createLastHistoryIndex<WorkbenchMessage>(
  message => message.role === 'assistant'
)
const lastNativeTurn = createLastHistoryIndex<RuntimeConversationTurn>(turn => turn.id !== null)
const EMPTY_DEVICES: NonNullable<MessageListProps['devices']> = []
const VIRTUAL_MESSAGE_OVERSCAN = 2
const FULLY_RENDERED_MESSAGE_COUNT = VIRTUAL_MESSAGE_OVERSCAN * 2 + 1
const MESSAGE_LIST_GAP_PX = 16
const MESSAGE_LIST_PADDING_TOP_PX = 32
const MESSAGE_LIST_PADDING_BOTTOM_PX = 8

export interface VirtualMessageMeasurement {
  messageId: string | null
  previousSize: number | null
  measuredSize: number
  previousTotalSize: number
  nextTotalSize: number
}

export const MessageList = memo(function MessageList({
  userMessageServices,
  virtualize = true,
  useContentVisibility = false,
  onVirtualMeasurement,
  renderVisualization,
  showProcessingStatus,
  messages,
  turns = EMPTY_TURNS,
  scrollElementRef,
  initialDistanceFromBottomPx = 0,
  scrollTailHeight = 0,
  onBeforeUserMessageToggle,
  onVirtualLayoutChange,
  layoutRevision,
  className,
  conversationKey,
  isWaitingForAssistant = false,
  waitingIndicatorStyle,
  animatedUserMessage,
  disableContentVisibility = false,
  forceVirtualMessageId = null,
  searchMessageId,
  devices = EMPTY_DEVICES,
  onContinueInNewConversation,
  onRetryFailedMessage,
  onSwitchModelForFailedMessage,
  onLoadFileChangesDiff,
  onRevertFileChanges,
  onOpenFileChangesReview,
  fileChangesDiffPreviewDisabledSubtaskId,
  onOpenWorkspaceFile,
  onOpenLocalSkillFile,
  onRequestUserInputSubmit,
  onRequestUserInputIgnore,
  onOpenAssistantPlan,
  onOpenSubagent,
  onEditLastUserMessage,
  canEditLastUserMessage = false,
  onForkMessage,
  hideRequestUserInputBlocks,
  hiddenRequestUserInputIds,
  onShareSelectionAsIssue,
  onAddSelectionToConversation: addSelection,
  onAskSelectionInSidebar,
  onFillSelectionToAnswer,
  virtualAnchorToEnd = true,
  virtualAnchor = 'end',
  virtualScrollAdjustmentEnabled = true,
  virtualizerRef,
  onVirtualScrollAdjustment,
  hasReaderAnchor,
  onNativeScrollRange,
  timelineItem,
  loadedTranscriptRanges,
  renderGapAfterMessage,
  renderActivityResult,
}: MessageListProps) {
  recordComponentRenderDiagnostic('message-list')
  const mainComposer = useContext(MainComposerActionContext)
  const listRef = useRef<HTMLDivElement>(null)
  // Register business font-cache invalidation before the native typography observer mounts.
  const fontEpoch = getMessageFontMetricsRevision()
  const [initialTypography] = useState(() => readMessageLayoutTypography(scrollElementRef?.current))
  const nativeTypography = useElementTypography(
    listRef,
    MESSAGE_LAYOUT_CSS_PROPERTIES,
    virtualize && scrollElementRef !== undefined,
    layoutRevision
  )
  const layout = useMemo(
    () => ({
      width: nativeTypography?.contentWidth ?? 0,
      typography: nativeTypography
        ? messageLayoutTypographyFromStyles(nativeTypography)
        : initialTypography,
      fontEpoch,
    }),
    [nativeTypography, initialTypography, fontEpoch]
  )
  const layoutWidth = layout.width
  const { layoutPropertiesKey, layoutKey } = useMemo(() => {
    const layoutPropertiesKey = JSON.stringify([
      className ?? null,
      layout.typography,
      layout.fontEpoch,
    ])
    return {
      layoutPropertiesKey,
      layoutKey: JSON.stringify([layoutWidth, layoutPropertiesKey]),
    }
  }, [className, layout.fontEpoch, layout.typography, layoutWidth])
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [submittingEditMessageId, setSubmittingEditMessageId] = useState<string | null>(null)
  const { messages: resolvedMessages, replies: replyQuestionsByMessageId } = useMemo(
    () => projectAsyncQuestionReplies(messages),
    [messages]
  )
  const runtimeTurnsById = useMemo(() => {
    indexRuntimeHistorySnapshot(turns)
    return {
      rows: turns,
      get: (id: string) => turns[findHistoryTurn(turns, id, 'last')],
    }
  }, [turns])
  const { visibleMessages: transcript, activityTurns } = useMemo(
    () =>
      visibleMessageHistory(
        messages,
        resolvedMessages,
        runtimeTurnsById,
        showProcessingStatus === false
      ),
    [messages, resolvedMessages, runtimeTurnsById, showProcessingStatus]
  )
  const itemTime = timelineItem && Date.parse(timelineItem.createdAt)
  const groupResults = useMemo(
    () =>
      createActivityResults(
        (before, after) =>
          before.id === searchMessageId ||
          after.id === searchMessageId ||
          (itemTime !== undefined &&
            Date.parse(before.createdAt) <= itemTime &&
            Date.parse(after.createdAt) > itemTime) ||
          Boolean(runtimeTranscriptGapBetween(before, after, loadedTranscriptRanges))
      ),
    [itemTime, loadedTranscriptRanges, searchMessageId]
  )
  const showActivities = Boolean(renderActivityResult)
  const activities = useMemo(
    () =>
      showActivities && activityTurns
        ? groupResults(resolvedMessages, transcript, activityTurns)
        : undefined,
    [showActivities, groupResults, resolvedMessages, transcript, activityTurns]
  )
  const visibleMessages = activities?.messages ?? transcript
  const findItemAnchor = useMemo(
    () =>
      itemTime === undefined
        ? undefined
        : createLastHistoryIndex<WorkbenchMessage>(
            message => Date.parse(message.createdAt) <= itemTime
          ),
    [itemTime]
  )
  const itemAnchor = findItemAnchor?.(visibleMessages) ?? -1
  // Native crash history may retain an open status; only its latest root turn is live.
  const latestNativeTurnId = turns[lastNativeTurn(turns)]?.id
  const editableUserMessageIndex = useMemo(() => {
    const index = editableLastUserMessageIndex(
      visibleMessages,
      Boolean(canEditLastUserMessage && onEditLastUserMessage)
    )
    const message = visibleMessages[index]
    if (message && typeof canEditLastUserMessage === 'function' && !canEditLastUserMessage(message))
      return -1
    return index
  }, [canEditLastUserMessage, onEditLastUserMessage, visibleMessages])
  const editableLastUserMessageId = visibleMessages[editableUserMessageIndex]?.id ?? null
  const activeEditingMessageId =
    editingMessageId === editableLastUserMessageId ? editingMessageId : null
  const activeSubmittingEditMessageId =
    submittingEditMessageId === editableLastUserMessageId ? submittingEditMessageId : null
  const shouldShowWaitingIndicator = useMemo(
    () =>
      isWaitingForAssistant &&
      // Outcome views hide the thinking indicator inside streaming assistant messages.
      (showProcessingStatus === false ||
        waitingIndicatorStyle === 'dots' ||
        !messageScrollState(resolvedMessages).streaming.some(
          message => message.role === 'assistant'
        )),
    [isWaitingForAssistant, showProcessingStatus, waitingIndicatorStyle, resolvedMessages]
  )
  const rowCount = visibleMessages.length + (shouldShowWaitingIndicator ? 1 : 0)
  const hasViewportRows = virtualize && scrollElementRef !== undefined
  // The complete list already fits within the virtualizer's render budget.
  // Keep the same row nodes and let the browser size them directly.
  const virtualMessages = hasViewportRows && rowCount > FULLY_RENDERED_MESSAGE_COUNT
  // Validate the actual column before hydrating sizes or preparing the transcript.
  const virtualLayoutReady = virtualMessages && layoutWidth > 0
  const virtualMeasurementKey =
    virtualMessages && conversationKey != null ? String(conversationKey) : null
  const {
    signatures: measurementSignatures,
    lastAssistant: visibleLastAssistant,
    geometry,
  } = useMemo(
    () => indexMessageRows(visibleMessages, virtualMessages),
    [visibleMessages, virtualMessages]
  )
  const lastAssistantMessageIdByTurn = activities?.lastAssistant ?? visibleLastAssistant
  const measurementLayout = useMemo(
    () => ({ key: layoutKey, ...measurementSignatures }),
    [layoutKey, measurementSignatures]
  )
  const initialMeasurementsCache = useMemo(
    () =>
      virtualMeasurementKey === null
        ? []
        : (getConversationVirtualMeasurements(virtualMeasurementKey, measurementLayout) ?? []),
    [measurementLayout, virtualMeasurementKey]
  )
  const measuredSizes = useMemo(
    () => new Map(initialMeasurementsCache.map(item => [item.key, item.size])),
    [initialMeasurementsCache]
  )
  const listLayoutClass = className
    ? 'mx-auto flex min-w-0 shrink-0 flex-col gap-4 pb-2 pt-8'
    : 'mx-auto flex w-full min-w-0 max-w-3xl shrink-0 flex-col gap-4 px-6 pb-2 pt-8'
  const forcedVirtualMessageIndex = useMemo(
    () =>
      forceVirtualMessageId === null
        ? -1
        : (activities?.rowFor(forceVirtualMessageId) ??
          findMessageIndex(visibleMessages, forceVirtualMessageId)),
    [forceVirtualMessageId, visibleMessages, activities]
  )
  const editingVirtualMessageIndex = activeEditingMessageId ? editableUserMessageIndex : -1
  const streamingVirtualMessageIndex = messageScrollState(visibleMessages).lastStreamingIndex
  const [previousRows, setRows] = useState(geometry)
  const geometryRows = sameGeometry(previousRows, geometry) ? previousRows : geometry
  if (previousRows !== geometryRows) setRows(geometryRows)
  // TanStack rebuilds its geometry when the key reader changes. Streamed text
  // updates keep the same rows and ResizeObserver supplies their real sizes.
  const getItemKey = useCallback(
    (index: number) => rowAt(geometryRows, index)?.id ?? 'assistant-waiting',
    [geometryRows]
  )
  const estimateSize = useCallback(
    (index: number) => {
      const message = visibleMessages[index]
      if (!message) return 32
      if (!virtualLayoutReady) return 220
      return Math.ceil(
        measuredSizes.get(message.id) ??
          getMessagePretextIntrinsicHeight(message, layoutWidth, layout.typography)
      )
    },
    [measuredSizes, layoutWidth, layout.typography, virtualLayoutReady, visibleMessages]
  )
  const rangeExtractor = useCallback(
    (range: VirtualRange) => {
      const indexes = defaultRangeExtractor(range)
      const forcedIndexes = [
        ...new Set([
          forcedVirtualMessageIndex,
          streamingVirtualMessageIndex,
          editingVirtualMessageIndex,
        ]),
      ].filter(index => index >= 0 && !indexes.includes(index))
      return [...indexes, ...forcedIndexes].sort((left, right) => left - right)
    },
    [forcedVirtualMessageIndex, streamingVirtualMessageIndex, editingVirtualMessageIndex]
  )
  const [viewportPort] = useState(createMessageListViewportPort)
  const [measurementCoordinator] = useState(() => new ConversationMeasurements())
  useLayoutEffect(() => {
    measurementCoordinator.advanceLayoutVersion()
  }, [conversationKey, layoutKey, measurementCoordinator, virtualLayoutReady])
  const recordMeasurement = useCallback(
    (row: HTMLElement, width: number, size: number) => {
      viewportPort.recordMeasurement(row, width, size, layoutWidth, measurementLayout)
    },
    [viewportPort, layoutWidth, measurementLayout]
  )
  const measureElement = useMessageRowMeasure(onVirtualMeasurement, recordMeasurement, layoutWidth)
  const {
    virtualizer: messageVirtualizer,
    tailHeight,
    scrollMargin,
    viewportReady,
  } = useConversationVirtualizer({
    count: rowCount,
    enabled: virtualLayoutReady,
    getItemKey,
    estimateSize,
    measureElement,
    gap: MESSAGE_LIST_GAP_PX,
    paddingStart: MESSAGE_LIST_PADDING_TOP_PX,
    paddingEnd: MESSAGE_LIST_PADDING_BOTTOM_PX,
    overscan: VIRTUAL_MESSAGE_OVERSCAN,
    anchorTo: virtualAnchor,
    scrollEndThreshold: virtualAnchorToEnd ? 8 : -1,
    followOnAppend: virtualAnchorToEnd ? 'auto' : false,
    rangeExtractor,
    initialMeasurementsCache,
    initialDistanceFromBottomPx,
    scrollTailHeight,
    scrollElementRef,
    listRef,
    virtualizerRef,
    onScrollAdjustment: onVirtualScrollAdjustment,
    measurementCoordinator,
  })
  messageVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = virtualScrollAdjustmentEnabled
    ? undefined
    : () => false
  const virtualTotalSize = virtualMessages ? messageVirtualizer.getTotalSize() : 0
  const virtualRows = messageVirtualizer.getVirtualItems()
  const { measureRow, measureRows } = useMessageRowMeasurements(
    listRef,
    messageVirtualizer,
    virtualLayoutReady,
    measurementCoordinator,
    hasReaderAnchor
  )
  const markdownWindowingState = useMemo(() => {
    const scope = createMarkdownWindowingScope(
      scrollElementRef,
      (element, materialized) => viewportPort.chunkLayout(scope, element, materialized),
      layout.typography.rootFontSize,
      onNativeScrollRange,
      viewportPort.canReadViewport
    )
    return { conversationKey, scope }
  }, [
    conversationKey,
    scrollElementRef,
    layoutPropertiesKey,
    layout.typography.rootFontSize,
    viewportPort,
    onNativeScrollRange,
  ])

  const hasSelectionActions = Boolean(
    onShareSelectionAsIssue ||
    mainComposer ||
    addSelection ||
    onAskSelectionInSidebar ||
    onFillSelectionToAnswer
  )
  const selectionMode = mainComposer && !onShareSelectionAsIssue ? 'text' : 'message'
  const selectionState = useMemo(
    () =>
      createMessageTextSelectionState(
        conversationKey,
        useContentVisibility,
        hasSelectionActions,
        selectionMode
      ),
    [conversationKey, useContentVisibility, hasSelectionActions, selectionMode]
  )
  const isTextSelectionActive = useSyncExternalStore(
    selectionState.subscribe,
    selectionState.isActive,
    selectionState.isActive
  )
  const observeSelection = useContentVisibility || hasSelectionActions
  useDocumentEvent('copy', selectionState.copy)
  useDocumentEvent('pointerup', selectionState.finalize, {
    enabled: observeSelection,
  })
  useDocumentEvent('pointercancel', selectionState.finalize, {
    enabled: observeSelection,
  })
  useDocumentEvent('mouseup', selectionState.finalize, {
    enabled: observeSelection,
  })
  useDocumentEvent('keyup', selectionState.finalize, {
    enabled: observeSelection,
  })
  useDocumentEvent('focusin', selectionState.finalize, {
    enabled: observeSelection,
  })
  useDocumentEvent('selectionchange', selectionState.schedule, {
    enabled: observeSelection,
  })
  useWindowEvent('blur', () => selectionState.update(), {
    enabled: observeSelection,
  })
  const attachList = useCallback(
    (element: HTMLDivElement | null) => {
      listRef.current = element
      if (!element) return
      const release = selectionState.attach(element)
      const releaseViewport = viewportPort.attach(element)
      return () => {
        listRef.current = null
        release()
        releaseViewport()
      }
    },
    [selectionState, viewportPort]
  )
  useLayoutEffect(() => {
    viewportPort.update({
      scope: markdownWindowingState.scope,
      virtual: virtualMessages,
      ready: virtualLayoutReady,
      layoutKey,
      layoutWidth,
      layoutPropertiesKey,
      measurementKey: virtualMeasurementKey,
      measurementLayout,
      virtualizer: messageVirtualizer,
      rows: virtualRows,
      totalSize: virtualTotalSize,
      searchMessageId,
      scrollElementRef,
      measureRow,
      measureRows,
      onLayoutChange: onVirtualLayoutChange,
    })
  })

  if (visibleMessages.length === 0 && !shouldShowWaitingIndicator) {
    return timelineItem ? <div className={className}>{timelineItem.content}</div> : null
  }

  const content = (
    <div
      ref={attachList}
      className={cn(listLayoutClass, className, virtualMessages && 'relative gap-0 pb-0 pt-0')}
      data-conversation-message-list=""
      data-conversation-layout-width={layoutWidth}
      data-conversation-message-count={messages.length}
      data-conversation-visible-count={visibleMessages.length}
      data-conversation-virtual-messages={virtualMessages}
      data-conversation-viewport-ready={viewportReady}
      data-conversation-virtualizer-enabled={messageVirtualizer.options.enabled}
      data-conversation-virtual-row-count={virtualRows.length}
      data-conversation-virtual-range={JSON.stringify(messageVirtualizer.range ?? null)}
      data-conversation-scroll-rect={JSON.stringify(messageVirtualizer.scrollRect ?? null)}
      data-conversation-scroll-connected={messageVirtualizer.scrollElement?.isConnected ?? false}
      data-conversation-scroll-element={
        messageVirtualizer.scrollElement
          ? (messageVirtualizer.scrollElement.dataset.testid ?? 'unmarked')
          : 'none'
      }
    >
      {observeSelection && (
        <MessageSelectionOverlay state={selectionState} conversationKey={conversationKey}>
          {(textSelection, applySelectionAction) => {
            const insert = mainComposer
              ? composerActionFor(mainComposer, textSelection.author, 'text')
              : addSelection
            return (
              <SelectionActionsPopover
                addButtonLabel={
                  mainComposer?.kind === 'quote' ? mainComposer.selectionLabel : mainComposer?.label
                }
                selectedText={textSelection.text}
                position={{ left: textSelection.left, top: textSelection.top }}
                onShareAsIssue={
                  onShareSelectionAsIssue && textSelection.content !== undefined
                    ? () =>
                        applySelectionAction(text =>
                          onShareSelectionAsIssue(text, {
                            ...textSelection,
                            messages,
                            turns,
                          })
                        )
                    : undefined
                }
                onAddToConversation={
                  insert ? () => applySelectionAction(insert, Boolean(mainComposer)) : undefined
                }
                onAskInSidebar={
                  onAskSelectionInSidebar
                    ? () => applySelectionAction(onAskSelectionInSidebar)
                    : undefined
                }
                onFillAnswer={
                  onFillSelectionToAnswer
                    ? () => applySelectionAction(onFillSelectionToAnswer)
                    : undefined
                }
              />
            )
          }}
        </MessageSelectionOverlay>
      )}
      {(virtualMessages
        ? virtualRows.map((virtualRow, position) => ({
            index: virtualRow.index,
            key: virtualRow.key,
            style: {
              flexShrink: 0,
              marginTop: Math.max(
                0,
                virtualRow.start - (virtualRows[position - 1]?.end ?? scrollMargin)
              ),
            } satisfies CSSProperties,
          }))
        : Array.from({ length: rowCount }, (_, index) => ({
            index,
            key: visibleMessages[index]?.id ?? 'assistant-waiting',
            style: undefined,
          }))
      ).map(row => {
        const { index } = row
        const message = visibleMessages[index]
        if (!message)
          return (
            <article
              key={row.key}
              data-index={hasViewportRows ? index : undefined}
              data-message-row={hasViewportRows ? true : undefined}
              style={row.style}
              className="min-w-0"
              role={waitingIndicatorStyle === 'dots' ? undefined : 'status'}
              data-testid="message-assistant-waiting"
            >
              {!visibleMessages.length && timelineItem?.content}
              <AssistantThinkingIndicator variant={waitingIndicatorStyle} />
            </article>
          )
        const nextRow = visibleMessages[index + 1]
        const nextResult = nextRow && activities?.result(nextRow)
        const nextMessage = nextResult ? transcript[nextResult.start] : nextRow
        const rowResult = searchMessageId === message.id ? undefined : activities?.result(message)
        // Presentation can replace the body, never the scroll and selection anchor.
        const renderArticle = (message: WorkbenchMessage, result?: typeof rowResult): ReactNode => {
          const failedClaudeEdit = isFailedClaudeEdit(message)
          const isHistoricalTurn = Boolean(
            message.turnId && latestNativeTurnId && message.turnId !== latestNativeTurnId
          )
          const isActiveTurn =
            message.role === 'assistant' && message.status === 'streaming' && !isHistoricalTurn
          const original = (
            <MessageListMessage
              message={message}
              runtimeTurn={
                message.turnId && lastAssistantMessageIdByTurn(message.turnId) === message.id
                  ? runtimeTurnsById.get(message.turnId)
                  : undefined
              }
              forceExpanded={searchMessageId === message.id}
              // Waiting for the next assistant must not keep a completed turn's process open.
              isActiveTurn={isActiveTurn}
              isHistoricalTurn={isHistoricalTurn}
              userMessageServices={userMessageServices}
              renderVisualization={renderVisualization}
              showProcessingStatus={showProcessingStatus}
              conversationKey={conversationKey}
              devices={devices}
              replyQuestions={replyQuestionsByMessageId.get(message.id)}
              editable={message.id === editableLastUserMessageId}
              editing={message.id === activeEditingMessageId}
              editSubmitting={message.id === activeSubmittingEditMessageId}
              setEditingMessageId={setEditingMessageId}
              setSubmittingEditMessageId={setSubmittingEditMessageId}
              onBeforeUserMessageToggle={onBeforeUserMessageToggle}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
              onOpenLocalSkillFile={onOpenLocalSkillFile}
              onEditLastUserMessage={onEditLastUserMessage}
              onContinueInNewConversation={onContinueInNewConversation}
              onRetryFailedMessage={
                failedClaudeEdit
                  ? !nextMessage && editableLastUserMessageId
                    ? () => setEditingMessageId(editableLastUserMessageId)
                    : undefined
                  : onRetryFailedMessage
              }
              onSwitchModelForFailedMessage={onSwitchModelForFailedMessage}
              onLoadFileChangesDiff={onLoadFileChangesDiff}
              onRevertFileChanges={onRevertFileChanges}
              onOpenFileChangesReview={onOpenFileChangesReview}
              fileChangesDiffPreviewDisabledSubtaskId={fileChangesDiffPreviewDisabledSubtaskId}
              onRequestUserInputSubmit={onRequestUserInputSubmit}
              onRequestUserInputIgnore={onRequestUserInputIgnore}
              onOpenAssistantPlan={onOpenAssistantPlan}
              onOpenSubagent={onOpenSubagent}
              hideRequestUserInputBlocks={hideRequestUserInputBlocks}
              hiddenRequestUserInputIds={hiddenRequestUserInputIds}
              onForkMessage={onForkMessage}
            />
          )
          return (
            <article
              className={cn(
                'min-w-0',
                useContentVisibility &&
                  !disableContentVisibility &&
                  searchMessageId !== message.id &&
                  !isTextSelectionActive &&
                  '[content-visibility:auto]',
                message.role === 'user' && 'flex justify-end'
              )}
              ref={
                message.role === 'user' && animatedUserMessage?.id === message.id
                  ? animatedUserMessage.ref
                  : undefined
              }
              data-live-reply={
                isActiveTurn && index === streamingVirtualMessageIndex ? '' : undefined
              }
              data-message-id={message.id}
              data-message-role={message.role}
              data-testid={`message-${message.role}`}
            >
              {result && renderActivityResult
                ? renderActivityResult(message, result.trigger, original, {
                    latest: result.latest,
                    previousCount: result.end - result.start,
                    previous: offset => {
                      const prior = transcript[result.start + offset]
                      return { message: prior, article: renderArticle(prior) }
                    },
                  })
                : original}
            </article>
          )
        }
        const searchableArticle = (
          <MarkdownWindowingDisabledContext.Provider value={searchMessageId === message.id}>
            {index === 0 && itemAnchor === -1 && timelineItem?.content}
            {renderArticle(message, rowResult)}
            {index === itemAnchor && timelineItem?.content}
          </MarkdownWindowingDisabledContext.Provider>
        )
        const gap = renderGapAfterMessage?.(message, nextMessage)
        return hasViewportRows ? (
          <div key={row.key} data-index={index} data-message-row style={row.style}>
            {searchableArticle}
            {gap}
          </div>
        ) : (
          <Fragment key={row.key}>
            {searchableArticle}
            {gap}
          </Fragment>
        )
      })}
      {virtualMessages && (
        <div
          aria-hidden="true"
          className="shrink-0"
          data-virtual-message-tail
          style={{
            height: Math.max(
              0,
              virtualTotalSize -
                tailHeight -
                (virtualRows.at(-1)?.end ?? scrollMargin) +
                scrollMargin
            ),
          }}
        />
      )}
    </div>
  )
  return (
    <MarkdownWindowingContext.Provider value={markdownWindowingState.scope}>
      {content}
    </MarkdownWindowingContext.Provider>
  )
})

// Moving the selection toolbar must not render the transcript on every scroll event.
function MessageSelectionOverlay({
  state,
  conversationKey,
  children,
}: {
  state: ReturnType<typeof createMessageTextSelectionState>
  conversationKey: MessageListProps['conversationKey']
  children: (
    selection: MessageTextSelection,
    apply: (action: (text: string) => void, preserveWhitespace?: boolean) => void
  ) => ReactNode
}) {
  const { isTextSelectionActive, textSelection } = useSyncExternalStore(
    state.subscribe,
    state.getSnapshot,
    state.getSnapshot
  )
  useWindowEvent('scroll', state.reposition, {
    capture: true,
    enabled: isTextSelectionActive || textSelection !== null,
  })
  if (!textSelection || textSelection.conversationKey !== conversationKey) return null
  return children(textSelection, (action, preserveWhitespace) => {
    action(preserveWhitespace ? textSelection.text : textSelection.text.trim())
    document.getSelection()?.removeAllRanges()
    state.clearCapture()
  })
}

function editableLastUserMessageIndex(messages: WorkbenchMessage[], canEdit: boolean): number {
  if (!canEdit) return -1

  const index = lastUserMessageIndex(messages)
  if (index < 0 || messageScrollState(messages).lastStreamingIndex > index) return -1
  return lastAssistant(messages) > index ? index : -1
}

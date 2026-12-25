import type { OpenSubagent } from './blocks/subagentPresentation'
import type { UserMessageServices } from './UserMessage'
import { recordComponentRenderDiagnostic } from './conversationDiagnostics'
import type { RenderMessageVisualization } from './AssistantMessage'
import { MessageListMessage } from './MessageListMessage'
import { MainComposerActionContext } from './mainComposerAction'
import { questionPresentationOverrides } from './answeredQuestionPresentation'
import { isStandInActivityMessage, isCompletedStandInActivityTrace } from './standInActivity'
import {
  isCancelledAssistantMessage,
  shouldHideFailedAssistantContent,
  getDisplayProcessingBlocks,
} from './assistantMessagePresentation'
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
import { stripPluginWorkspaceResultMarkers } from '@wegent/chat-core/plugin-workspace-result'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { AssistantThinkingIndicator } from './AssistantThinkingIndicator'
import type { RequestUserInputPayload } from './RequestUserInputCard'
import { projectAsyncQuestionReplies } from '@wegent/chat-core/runtime-user-input'
import {
  getMessagePretextIntrinsicHeight,
  getMessageLayoutSignature,
  readMessageLayoutTypography,
  messageLayoutTypographyFromStyles,
  MESSAGE_LAYOUT_CSS_PROPERTIES,
  getMessageFontMetricsRevision,
} from './messagePretextLayout'
import type { AssistantPlanOpenRequest } from './AssistantPlanCard'
import { getConversationVirtualMeasurements } from './conversationViewportCache'
import type { ConversationLayoutChangeReason } from './scrollableMessageTypes'
import { SelectionActionsPopover } from './SelectionActionsPopover'
import {
  useConversationVirtualizer,
  type ConversationVirtualizer,
} from './useConversationVirtualizer'
import { ConversationMeasurements } from './conversationMeasurements'
import { useMessageRowMeasure, useMessageRowMeasurements } from './useMessageRowMeasurements'
import {
  createMarkdownWindowingScope,
  useMarkdownWindowingViewport,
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
  timelineItem?: { createdAt: string; content: ReactNode }
  renderActivityResult?: (
    message: WorkbenchMessage,
    activity: WorkbenchMessage,
    original: ReactNode
  ) => ReactNode
  renderGapAfterMessage?: (
    message: WorkbenchMessage,
    nextMessage: WorkbenchMessage | undefined
  ) => ReactNode
}

const EMPTY_TURNS: RuntimeConversationTurn[] = []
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
  renderGapAfterMessage,
  renderActivityResult,
}: MessageListProps) {
  recordComponentRenderDiagnostic('message-list')
  const mainComposer = useContext(MainComposerActionContext)
  const onAddSelectionToConversation = mainComposer?.append ?? addSelection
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
    return { layoutPropertiesKey, layoutKey: JSON.stringify([layoutWidth, layoutPropertiesKey]) }
  }, [className, layout.fontEpoch, layout.typography, layoutWidth])
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [submittingEditMessageId, setSubmittingEditMessageId] = useState<string | null>(null)
  const { messages: resolvedMessages, replies: replyQuestionsByMessageId } = useMemo(
    () => projectAsyncQuestionReplies(messages),
    [messages]
  )
  const runtimeTurnsById = useMemo(() => {
    const byId = new Map<string, RuntimeConversationTurn>()
    turns.forEach(turn => {
      if (turn.id) byId.set(turn.id, turn)
    })
    return byId
  }, [turns])
  const { visibleMessages, activityTurns } = useMemo(() => {
    const overrides = questionPresentationOverrides(
      messages,
      resolvedMessages,
      showProcessingStatus === false
    )
    const activityMessages = new Set<WorkbenchMessage>()
    const activityTurns = new Map<string, WorkbenchMessage>()
    const userTurns = new Set<string>()
    resolvedMessages.forEach(message => {
      if (isStandInActivityMessage(message)) {
        activityMessages.add(message)
        if (message.turnId) activityTurns.set(message.turnId, message)
      } else if (message.role === 'user' && message.turnId) {
        userTurns.add(message.turnId)
      }
    })
    for (const turnId of userTurns) activityTurns.delete(turnId)
    const visibleMessages: WorkbenchMessage[] = []
    resolvedMessages.forEach((original, index) => {
      if (activityMessages.has(original)) return
      const message = overrides.get(index) ?? original
      if (shouldInclude(message, original)) visibleMessages.push(message)
    })

    function shouldInclude(message: WorkbenchMessage, original: WorkbenchMessage) {
      const questionSummaryRemoved = message !== original
      if (questionSummaryRemoved && !shouldRenderMessage(message, false)) return false
      if (message.turnId && activityTurns.has(message.turnId) && message.role === 'assistant') {
        const turn = runtimeTurnsById.get(message.turnId)
        if (message.status !== 'done' || (turn && turn.status !== 'done')) return true
        if (
          turn?.error ||
          turn?.stoppedNotice ||
          turn?.fileChanges ||
          turn?.references?.length ||
          turn?.memoryCitations?.length
        )
          return true
        if (isCompletedStandInActivityTrace(message)) return false
      }
      return questionSummaryRemoved || shouldRenderMessage(message)
    }
    return { visibleMessages, activityTurns }
  }, [messages, resolvedMessages, runtimeTurnsById, showProcessingStatus])
  const itemTime = timelineItem && Date.parse(timelineItem.createdAt)
  const itemAnchor = useMemo(
    () =>
      itemTime === undefined
        ? -1
        : findLastIndex(visibleMessages, message => Date.parse(message.createdAt) <= itemTime),
    [itemTime, visibleMessages]
  )
  // Native crash history may retain an open status; only its latest root turn is live.
  const latestNativeTurnId = turns[findLastIndex(turns, turn => turn.id !== null)]?.id
  const lastAssistantMessageIdByTurn = useMemo(() => {
    const result = new Map<string, string>()
    visibleMessages.forEach(message => {
      if (message.role === 'assistant' && message.turnId) {
        result.set(message.turnId, message.id)
      }
    })
    return result
  }, [visibleMessages])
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
        !resolvedMessages.some(
          message => message.role === 'assistant' && message.status === 'streaming'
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
  const measurementSignatures = useMemo(
    () =>
      new Map(
        virtualMessages
          ? visibleMessages.map(message => [message.id, getMessageLayoutSignature(message)])
          : []
      ),
    [visibleMessages, virtualMessages]
  )
  const measurementLayout = useMemo(
    () => ({ key: layoutKey, messages: measurementSignatures }),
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
        : visibleMessages.findIndex(message => message.id === forceVirtualMessageId),
    [forceVirtualMessageId, visibleMessages]
  )
  const editingVirtualMessageIndex = activeEditingMessageId ? editableUserMessageIndex : -1
  const streamingVirtualMessageIndex = useMemo(
    () => findLastIndex(visibleMessages, message => message.status === 'streaming'),
    [visibleMessages]
  )
  const sizingKey = useCallback(
    (message: WorkbenchMessage) =>
      message.status === 'streaming' ? undefined : measurementSignatures.get(message.id),
    [measurementSignatures]
  )
  const readRows = () =>
    visibleMessages.map(message => ({
      id: message.id,
      size: sizingKey(message),
    }))
  const [previousRows, setRows] = useState(readRows)
  const rowsChanged = useMemo(
    () =>
      previousRows.length !== visibleMessages.length ||
      visibleMessages.some(
        (message, index) =>
          message.id !== previousRows[index].id || sizingKey(message) !== previousRows[index].size
      ),
    [previousRows, sizingKey, visibleMessages]
  )
  const geometryRows = rowsChanged ? readRows() : previousRows
  if (rowsChanged) setRows(geometryRows)
  // TanStack rebuilds its geometry when the key reader changes. Streamed text
  // updates keep the same rows and ResizeObserver supplies their real sizes.
  const getItemKey = useCallback(
    (index: number) => geometryRows[index]?.id ?? 'assistant-waiting',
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
  useMarkdownWindowingViewport(markdownWindowingState.scope)

  const hasSelectionActions = Boolean(
    onShareSelectionAsIssue ||
    onAddSelectionToConversation ||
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
          {(textSelection, applySelectionAction) => (
            <SelectionActionsPopover
              addButtonLabel={mainComposer?.label}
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
                onAddSelectionToConversation
                  ? () => applySelectionAction(onAddSelectionToConversation, Boolean(mainComposer))
                  : undefined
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
          )}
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
        const nextMessage = visibleMessages[index + 1]
        const failedClaudeEdit = isFailedClaudeEdit(message)
        const isHistoricalTurn = Boolean(
          message.turnId && latestNativeTurnId && message.turnId !== latestNativeTurnId
        )
        const article = (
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
            data-message-id={message.id}
            data-testid={`message-${message.role}`}
          >
            <MessageListMessage
              message={message}
              runtimeTurn={
                message.turnId && lastAssistantMessageIdByTurn.get(message.turnId) === message.id
                  ? runtimeTurnsById.get(message.turnId)
                  : undefined
              }
              forceExpanded={searchMessageId === message.id}
              // Waiting for the next assistant must not keep a completed turn's process open.
              isActiveTurn={
                message.role === 'assistant' && message.status === 'streaming' && !isHistoricalTurn
              }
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
          </article>
        )
        const activity =
          renderActivityResult &&
          message.turnId &&
          searchMessageId !== message.id &&
          lastAssistantMessageIdByTurn.get(message.turnId) === message.id
            ? activityTurns.get(message.turnId)
            : undefined
        const searchableArticle = (
          <MarkdownWindowingDisabledContext.Provider value={searchMessageId === message.id}>
            {index === 0 && itemAnchor === -1 && timelineItem?.content}
            {activity && renderActivityResult
              ? renderActivityResult(message, activity, article)
              : article}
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

function shouldRenderMessage(message: WorkbenchMessage, allowEmptyStreaming = true): boolean {
  if (message.role !== 'assistant') return true
  if ((allowEmptyStreaming && message.status === 'streaming') || message.status === 'failed')
    return true
  if (isCancelledAssistantMessage(message)) return true
  if (message.fileChanges) return true
  if (message.references?.length || message.memoryCitations?.length) {
    return true
  }

  const visibleContent = shouldHideFailedAssistantContent(message)
    ? ''
    : stripPluginWorkspaceResultMarkers(message.content)
  if (visibleContent.trim()) return true

  return getDisplayProcessingBlocks(message.blocks).length > 0
}

function editableLastUserMessageIndex(messages: WorkbenchMessage[], canEdit: boolean): number {
  if (!canEdit) return -1

  const lastUserIndex = findLastIndex(messages, message => message.role === 'user')
  if (lastUserIndex === -1) return -1

  const followingMessages = messages.slice(lastUserIndex + 1)
  if (followingMessages.length === 0) return -1
  if (followingMessages.some(message => message.status === 'streaming')) return -1
  if (!followingMessages.some(message => message.role === 'assistant')) return -1

  return lastUserIndex
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && predicate(item)) return index
  }
  return -1
}

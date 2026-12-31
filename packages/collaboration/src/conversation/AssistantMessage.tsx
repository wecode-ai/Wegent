import { useSubagentSummary } from './blocks/SubagentSummary'
import { getProcessingAnchor, type OpenSubagent } from './blocks/subagentPresentation'
import type {
  Attachment,
  RequestUserInputPayload,
  RequestUserInputResponse,
  TurnFileChangesSummary,
} from '@wegent/chat-core/runtime'
import { recordComponentRenderDiagnostic } from './conversationDiagnostics'
import type {
  ProcessingBlock,
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { getRuntimeMessageActiveThinking } from '@wegent/chat-core/runtime-thinking'
import {
  appendHistory,
  historyParts,
  isKnownTextAppend,
  runtimeTurnTailRevisionKey,
} from '@wegent/chat-core/runtime-conversation-turns'
import { getAssistantContentPresentation } from '@wegent/chat-core'
import { ChevronDown } from 'lucide-react'
import {
  createContext,
  Fragment,
  memo,
  use,
  useMemo,
  useState,
  useSyncExternalStore,
  type ContextType,
  type ReactNode,
} from 'react'
import type { AttachmentImageServices } from '../issue-detail/AttachmentImageView'
import { AssistantMarkdown, type AssistantMarkdownProps } from '../markdown/AssistantMarkdown'
import { Button as ControlButton } from '../markdown/Button'
import { MarkdownOutputActionContext, useMarkdownServices } from '../markdown/MarkdownServices'
import type { MarkdownFileOpenOptions as WorkspaceFileOpenOptions } from '../markdown/MarkdownServices'
import { AssistantErrorCard } from './AssistantErrorCard'
import type { AssistantPlanOpenRequest } from './AssistantPlanCard'
import { AssistantThinkingIndicator } from './AssistantThinkingIndicator'
import { CodexMemoryCitations, CodexReferenceList } from './CodexTurnArtifacts'
import { useConversationTranslation } from './ConversationTranslation'
import { FileChangesCard } from './FileChangesCard'
import { GeneratedImageGallery } from './GeneratedImageGallery'
import { prepareToolImageGallery, projectAssistantMarkdownImages } from './assistantImageGallery'
import { MessageHoverActions } from './MessageHoverActions'
import { ProcessingDurationLabel } from './ProcessingDurationLabel'
import { useToolInteractionServices } from './ToolInteractionServices'
import {
  getAssistantRenderProjection,
  getMessageDisplayStateKey,
  getLastAssistantTextItemId,
  getMessageTimestampMs,
  getProcessingSummaryStartMs,
  getStoppedElapsedDuration,
  getWebSearchToolBlocks,
  hasSameAssistantRenderInputs,
  collectProcessingActivity,
  isCancelledAssistantMessage,
  shouldShowAssistantThinkingIndicator,
  splitProcessingBlocks,
  type RuntimeDisplaySegment,
} from './assistantMessagePresentation'
import { ToolBlocksDisplay } from './blocks/ToolBlocksDisplay'
import { WebSearchSourcesChip } from './blocks/WebSearchSources'
import { getFileEditDurationsBySourceBlock } from './blocks/fileEditDurations'
import {
  collapsePersistentProcessingExpansions,
  getProcessingDetailStateKey,
  useAnyPersistentProcessingExpansion,
  usePersistentProcessingExpansion,
} from './blocks/processingExpansionState'
import { getWebSearchSourceItems } from './blocks/webSearchActivity'
import { getAssistantReferences } from './codexReferences'
import { connectorAuthText } from './connectorAuth'

export type RenderMessageVisualization = (
  part: Parameters<NonNullable<AssistantMarkdownProps['renderVisualization']>>[0],
  fileChanges: TurnFileChangesSummary | undefined
) => ReactNode

interface AssistantMessageProps {
  imageServices: AttachmentImageServices<Attachment>
  showProcessingStatus?: boolean
  renderVisualization?: RenderMessageVisualization
  message: WorkbenchMessage
  // A defined value means the parent row already subscribed to the batch.
  textBatched?: boolean
  runtimeTurn?: RuntimeConversationTurn
  conversationKey?: string | number | null
  isActiveTurn?: boolean
  isHistoricalTurn?: boolean
  forceExpanded?: boolean
  devices: Array<{ device_id: string; status: string }>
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
  onRequestUserInputSubmit?: (response: RequestUserInputResponse) => void
  onRequestUserInputIgnore?: (payload: RequestUserInputPayload) => void
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
  onOpenSubagent?: OpenSubagent
  hideRequestUserInputBlocks?: boolean
  hiddenRequestUserInputIds?: ReadonlySet<string>
  onFork?: (message: WorkbenchMessage) => Promise<void> | void
}

const splitDisplayBlocks = new WeakMap<
  ProcessingBlock[],
  ReturnType<typeof splitProcessingBlocks>
>()

function splitDisplayProcessingBlocks(blocks: ProcessingBlock[]) {
  const cached = splitDisplayBlocks.get(blocks)
  if (cached) return cached
  // These view-owned arrays and their canonical blocks are immutable between updates.
  const segments = splitProcessingBlocks(blocks)
  splitDisplayBlocks.set(blocks, segments)
  return segments
}

function retainProcessingSegments(
  next: RuntimeDisplaySegment[],
  previous: RuntimeDisplaySegment[]
): RuntimeDisplaySegment[] {
  const previousById = new Map(
    previous.flatMap(segment =>
      segment.kind === 'processing' ? [[segment.id, segment] as const] : []
    )
  )
  return next.map(segment => {
    if (segment.kind !== 'processing') return segment
    const prior = previousById.get(segment.id)
    return prior &&
      prior.blocks.length === segment.blocks.length &&
      prior.blocks.every((block, index) => block === segment.blocks[index])
      ? prior
      : segment
  })
}

function segmentAnchor(blocks: ProcessingBlock[]) {
  return blocks.length ? getProcessingAnchor(blocks[0]) : undefined
}

function projectProcessingSegments(
  blocks: ProcessingBlock[],
  previous: ReturnType<typeof splitProcessingBlocks> = []
): ReturnType<typeof splitProcessingBlocks> {
  const segments = splitDisplayProcessingBlocks(blocks)
  if (!previous.length || segments === previous) return segments
  const previousByBlock = new Map(previous.map(segment => [segmentAnchor(segment.blocks), segment]))
  return segments.map(segment => {
    const prior = previousByBlock.get(segmentAnchor(segment.blocks))
    return prior?.kind === segment.kind &&
      prior.blocks.length === segment.blocks.length &&
      prior.blocks.every((block, index) => block === segment.blocks[index])
      ? prior
      : segment
  })
}

function createAssistantMessageProjector() {
  let prefix: { source: RuntimeDisplaySegment[]; retained: RuntimeDisplaySegment[] } | undefined
  let previousMessage: WorkbenchMessage | undefined
  let previousProjection: ReturnType<typeof getAssistantRenderProjection> | undefined
  let processingSegments: ReturnType<typeof splitProcessingBlocks> = []

  return (message: WorkbenchMessage) => {
    const previous = previousProjection
    // Reasoning is rendered separately from this immutable prose and tool projection.
    if (
      previous &&
      previousMessage &&
      (previousMessage === message || hasSameAssistantRenderInputs(previousMessage, message))
    ) {
      return { result: previous, processingSegments }
    }

    const result = getAssistantRenderProjection(message, false, previous)
    processingSegments = result.interleaved
      ? []
      : previous && !previous.interleaved && previous.blocks === result.blocks
        ? processingSegments
        : projectProcessingSegments(result.blocks, processingSegments)
    previousMessage = message
    previousProjection = result
    if (result.interleaved && previous) {
      const { history, tail } = historyParts(result.segments)
      // Only the trailing prose changed. Reconcile the immutable tool history
      // once and preserve its row identities until the prefix changes.
      if (tail.length === 1 && tail[0].kind === 'content') {
        if (prefix?.source !== history)
          prefix = { source: history, retained: retainProcessingSegments(history, previous.segments) }
        previousProjection = { ...result, segments: appendHistory(prefix.retained, tail) }
      } else {
        prefix = undefined
        previousProjection = {
          ...result,
          segments: retainProcessingSegments(result.segments, previous.segments),
        }
      }
    } else prefix = undefined
    return { result: previousProjection, processingSegments }
  }
}

export const BatchedAssistantMessageContext = createContext<{
  getSnapshot: () => {
    messages: WorkbenchMessage[]
    turns: RuntimeConversationTurn[]
  }
  subscribe: (listener: () => void) => () => void
} | null>(null)

const emptyBatch = () => null
const emptyProse = () => undefined
type Batch = NonNullable<ContextType<typeof BatchedAssistantMessageContext>>
type Prose = AssistantMarkdownProps['prose']
const RowReplyText = createContext<Prose>(undefined)
const ProjectedReplyText = createContext<Prose>(undefined)
const MemoAssistantMessage = memo(AssistantMessage)

// A row with no processing history can validate a text append before entering
// the message projector. Tool rows need its narrative and timeline metadata.
export function AssistantRow(props: AssistantMessageProps) {
  recordComponentRenderDiagnostic('assistant-row')
  const plain = !props.message.blocks?.length
  const reply = useBatchedReply(props, plain)
  return (
    <RowReplyText value={reply.prose}>
      <MemoAssistantMessage
        {...props}
        message={reply.message}
        runtimeTurn={reply.runtimeTurn}
        textBatched={plain ? reply.textBatched : undefined}
      />
    </RowReplyText>
  )
}

function isPlainReply(message: WorkbenchMessage) {
  const items = message.runtimeDisplayItems
  return !items?.length || (items.length === 1 && items[0].type === 'assistant_text')
}

function ReplyMarkdown(props: AssistantMarkdownProps) {
  recordComponentRenderDiagnostic('reply-markdown')
  const prose = props.textBatched ? (use(RowReplyText) ?? use(ProjectedReplyText)) : undefined
  // Buffered Markdown already owns a subscription. Direct renderers read here.
  const { streamingTextFlushIntervalMs = 0 } = useMarkdownServices()
  const direct = streamingTextFlushIntervalMs > 0 ? undefined : prose
  const read = direct?.getSnapshot ?? emptyProse
  const text = useSyncExternalStore(direct?.subscribe ?? subscribeIdleResource, read, read)
  return <AssistantMarkdown {...props} prose={prose} content={text ?? props.content} />
}

// Share the append check across row and Markdown subscriptions. Structural
// changes return the full snapshot so the row resumes normal rendering.
function selectReply(batch: Batch, row: WorkbenchMessage, rowTurn?: RuntimeConversationTurn) {
  let previous: ReturnType<Batch['getSnapshot']> | undefined
  let content: string | null = null
  const read = () => {
    const snapshot = batch.getSnapshot()
    if (previous !== snapshot) {
      const latest = snapshot.messages.at(-1)
      const turn = snapshot.turns.at(-1)
      const liveTurn = rowTurn && turn?.id === rowTurn.id ? turn : undefined
      content =
        latest === row && liveTurn === rowTurn
          ? visibleReplyText(row)
          : latest?.id === row.id
            ? streamingReplyText(row, latest, rowTurn, liveTurn)
            : null
      previous = snapshot
    }
    return content === null ? snapshot : null
  }
  return {
    read,
    prose: {
      subscribe: batch.subscribe,
      getSnapshot: () => {
        read()
        return content ?? undefined
      },
    },
  }
}

function useBatchedReply(
  props: AssistantMessageProps,
  subscribe: boolean,
  projection?: ReturnType<typeof getAssistantRenderProjection>
) {
  const { message: row, runtimeTurn: rowTurn } = props
  const batch = subscribe && props.isActiveTurn ? use(BatchedAssistantMessageContext) : null
  const selection = useMemo(
    () =>
      batch && !props.isHistoricalTurn && canStreamReply(row, projection)
        ? selectReply(batch, row, rowTurn)
        : undefined,
    [batch, props.isHistoricalTurn, row, rowTurn, projection]
  )
  const read = selection?.read ?? batch?.getSnapshot ?? emptyBatch
  const snapshot = useSyncExternalStore(batch?.subscribe ?? subscribeIdleResource, read, read)
  const tail = snapshot?.messages.at(-1)
  const batched = tail?.id === row.id
  // Preserve any answers projected onto the row's tools.
  const latest = batched ? tail : row
  const message = latest.blocks === row.blocks ? latest : { ...latest, blocks: row.blocks }
  const turn = batched ? snapshot?.turns.at(-1) : undefined
  const liveTurn = rowTurn && turn?.id === rowTurn.id ? turn : undefined
  const prose = snapshot ? undefined : selection?.prose
  return {
    prose,
    message,
    runtimeTurn: liveTurn ?? rowTurn,
    textBatched: batched || Boolean(prose || props.textBatched),
  }
}

export function AssistantMessage(props: AssistantMessageProps) {
  recordComponentRenderDiagnostic('assistant-message')
  const { message: row } = props
  // The cache changes only object identities. Any render can recompute the projection.
  const projectMessage = useMemo(createAssistantMessageProjector, [])
  const baseline = useMemo(() => projectMessage(row), [projectMessage, row])
  const {
    prose,
    message: displayedMessage,
    runtimeTurn: displayedTurn,
    textBatched,
  } = useBatchedReply(props, props.textBatched === undefined, baseline.result)
  const display = displayedMessage === row ? baseline : projectMessage(displayedMessage)
  const body = useMemo(
    () => (
      <AssistantMessageContent
        {...props}
        message={displayedMessage}
        runtimeTurn={displayedTurn}
        textBatched={textBatched}
        renderProjection={display.result}
        processingSegments={display.processingSegments}
        thinkingContent={
          !props.isHistoricalTurn && !display.result.cancelled
            ? getRuntimeMessageActiveThinking(displayedMessage)
            : ''
        }
      />
    ),
    [props, displayedMessage, displayedTurn, textBatched, display]
  )
  return <ProjectedReplyText value={prose}>{body}</ProjectedReplyText>
}

function canStreamReply(
  message: WorkbenchMessage,
  result?: ReturnType<typeof getAssistantRenderProjection>
) {
  if (message.status !== 'streaming' || isCancelledAssistantMessage(message)) return false
  if (!result) return isPlainReply(message) && Boolean(visibleReplyText(message))
  // Narrative blocks depend on deduplication against the growing reply. Only
  // share a tool history followed by one uninterrupted prose region.
  const tail = message.runtimeDisplayItems?.at(-1)
  return (
    (!tail || (tail.type === 'assistant_text' && tail.id === result.finalRegion.id)) &&
    !result.hasNarrative &&
    !result.interleaved &&
    !result.auth &&
    Boolean(result.content.trim()) &&
    !result.content.includes('![')
  )
}

function streamingReplyText(
  row: WorkbenchMessage,
  message: WorkbenchMessage,
  before?: RuntimeConversationTurn,
  after?: RuntimeConversationTurn
) {
  if (
    message.status !== 'streaming' ||
    row.runtimeStatus !== message.runtimeStatus ||
    row.turnId !== message.turnId ||
    row.streamingThinkingContent !== message.streamingThinkingContent ||
    row.source?.source !== message.source?.source ||
    row.fileChanges !== message.fileChanges ||
    before?.startedAt !== after?.startedAt ||
    row.runtimeDisplayItems?.at(-1)?.id !== message.runtimeDisplayItems?.at(-1)?.id
  )
    return null
  if (!row.blocks?.length) {
    if (!isPlainReply(message)) return null
    // Markdown windowing belongs to the leaf. The reducer can prove a long
    // append without comparing the entire retained prefix on every batch.
    const first = before?.items.at(-1)
    const next = after?.items.at(-1)
    const appended =
      before &&
      after &&
      first &&
      next &&
      first.id === row.runtimeDisplayItems?.[0]?.id &&
      runtimeTurnTailRevisionKey(before) === runtimeTurnTailRevisionKey(after) &&
      isKnownTextAppend(first, next)
    if (!appended && !message.content.startsWith(row.content)) return null
  } else if (
    // The reducer preserves this revision only when the tool prefix is unchanged.
    row.runtimeDisplayItems !== message.runtimeDisplayItems &&
    (!before || !after || runtimeTurnTailRevisionKey(before) !== runtimeTurnTailRevisionKey(after))
  ) {
    return null
  }
  return visibleReplyText(message)
}

function visibleReplyText(message: WorkbenchMessage) {
  const { content } = getAssistantContentPresentation(message)
  return content.trim() && !content.includes('![') && !connectorAuthText(message, content)
    ? content
    : null
}

function AssistantMessageContent({
  imageServices,
  renderVisualization,
  showProcessingStatus = true,
  message,
  textBatched,
  runtimeTurn,
  conversationKey,
  isActiveTurn = false,
  isHistoricalTurn = false,
  forceExpanded = false,
  devices,
  onContinueInNewConversation,
  onRetryFailedMessage,
  onSwitchModelForFailedMessage,
  onLoadFileChangesDiff,
  onRevertFileChanges,
  onOpenFileChangesReview,
  fileChangesDiffPreviewDisabledSubtaskId,
  onOpenWorkspaceFile,
  onRequestUserInputSubmit,
  onRequestUserInputIgnore,
  onOpenAssistantPlan,
  onOpenSubagent,
  hideRequestUserInputBlocks,
  hiddenRequestUserInputIds,
  onFork,
  renderProjection,
  processingSegments,
  thinkingContent,
}: AssistantMessageProps & {
  renderProjection: ReturnType<typeof getAssistantRenderProjection>
  processingSegments: ReturnType<typeof splitProcessingBlocks>
  thinkingContent: string
}) {
  recordComponentRenderDiagnostic('assistant-message-content')
  const { t } = useConversationTranslation()
  const interactions = useToolInteractionServices()
  const markdownServices = useMarkdownServices()
  const isCancelled = isCancelledAssistantMessage(message)
  const stoppedElapsedDuration =
    showProcessingStatus && isCancelled && message.stoppedNotice !== false
      ? getStoppedElapsedDuration(message, runtimeTurn)
      : null
  const shouldShowStoppedNotice = isCancelled && message.stoppedNotice !== false
  const {
    content: visibleContent,
    hidden: shouldHideContent,
    blocks: displayBlocks,
    interleaved: hasProcessingAfterContent,
    segments: orderedRuntimeSegments,
  } = renderProjection
  const hiddenErrorContent =
    message.status === 'failed' && shouldHideContent ? message.content.trim() : undefined
  const fileEditDurationsBySourceBlock = useMemo(
    () => getFileEditDurationsBySourceBlock(displayBlocks),
    [displayBlocks]
  )
  const lastIndex = processingSegments.length - 1
  const endsWithTool = processingSegments[lastIndex]?.kind === 'tool'
  const lastToolSegment = endsWithTool ? lastIndex : lastIndex - 1
  const lastNarrativeSegment = endsWithTool ? lastIndex - 1 : lastIndex
  const hasBlocks = displayBlocks.length > 0
  const hasProcessingActivity =
    hasBlocks || message.blocks?.some(block => block.type === 'thinking')
  const hasVisibleContent = Boolean(visibleContent.trim())
  const isStreaming = !isHistoricalTurn && !isCancelled && message.status === 'streaming'
  // Prose and reasoning deltas reuse the projected tool history.
  const { hasRunningBlocks, hasPlanResponse, mcpBlocks, subagents } = useMemo(
    () => collectProcessingActivity(displayBlocks),
    [displayBlocks]
  )
  const isAssistantSettled =
    isHistoricalTurn || isCancelled || message.status === 'done' || message.status === 'failed'
  const isAssistantRunning = !isAssistantSettled && (isStreaming || hasRunningBlocks)
  const canShowFinalArtifacts = !isAssistantRunning
  const shouldShowProcessingSummary = hasBlocks
  const processingStateKey = getMessageDisplayStateKey(conversationKey, message)
  // Guidance reconciliation can reanchor an assistant view within the same turn.
  // Tool and group state belongs to stable turn members, not that view's ID.
  const processingItemScopeKey = message.turnId
    ? `${conversationKey ?? 'default'}:turn:${message.turnId}`
    : processingStateKey
  const [finalProcessingExpanded, setFinalProcessingExpanded] = usePersistentProcessingExpansion(
    `${processingStateKey}:final-processing`
  )
  const isProcessingOnlyBeforeGuidance =
    Boolean(message.runtimeGuidanceSplitBefore) && !hasVisibleContent
  const orderedProcessingSegments = useMemo(
    () =>
      hasProcessingAfterContent
        ? orderedRuntimeSegments.map(segment =>
            segment.kind === 'content' ? [] : splitDisplayProcessingBlocks(segment.blocks)
          )
        : [],
    [hasProcessingAfterContent, orderedRuntimeSegments]
  )
  const expandedToolDetailStateKeys = useMemo(
    () => displayBlocks.map(block => getProcessingDetailStateKey(processingItemScopeKey, block.id)),
    [displayBlocks, processingItemScopeKey]
  )
  const hasExpandedToolDetail = useAnyPersistentProcessingExpansion(expandedToolDetailStateKeys)
  const isFinalProcessingExpanded =
    forceExpanded || finalProcessingExpanded || hasExpandedToolDetail
  const summary = useSubagentSummary(
    subagents,
    showProcessingStatus && (!isCancelled || shouldShowStoppedNotice) ? onOpenSubagent : undefined
  )
  const usesFinalProcessingShell =
    !(summary?.compact && summary.total === displayBlocks.length) &&
    showProcessingStatus &&
    hasBlocks &&
    !isAssistantRunning &&
    !isActiveTurn &&
    !hasPlanResponse &&
    !hasRunningBlocks &&
    !isCancelled &&
    !hasProcessingAfterContent &&
    ((isProcessingOnlyBeforeGuidance && !isActiveTurn) ||
      (hasVisibleContent &&
        !message.runtimeGuidanceSplitBefore &&
        !message.runtimeGuidanceContinuation))
  const hideSubagents = Boolean(
    summary && (summary.compact || !usesFinalProcessingShell || !isFinalProcessingExpanded)
  )
  const subagentLabel = hideSubagents && summary && (
    <>
      <span aria-hidden="true">·</span>
      {summary.content}
    </>
  )
  const toggleFinalProcessing = () => {
    if (isFinalProcessingExpanded) {
      setFinalProcessingExpanded(false)
      collapsePersistentProcessingExpansions(expandedToolDetailStateKeys)
      return
    }
    setFinalProcessingExpanded(true)
  }
  const shouldShowThinking = useMemo(
    () =>
      shouldShowAssistantThinkingIndicator({
        isStreaming,
        blocks: displayBlocks,
        hasVisibleContent,
      }),
    [displayBlocks, hasVisibleContent, isStreaming]
  )
  const webSearchSources =
    canShowFinalArtifacts && hasVisibleContent
      ? getWebSearchSourceItems(getWebSearchToolBlocks(displayBlocks))
      : []
  const memoryCitations = message.memoryCitations ?? []
  const resolveImageArtifact =
    markdownServices.readMarkdownImage || markdownServices.resolveImageUrl
      ? undefined
      : markdownServices.resolveImageArtifact
  const fallbackImageAlt = useMemo(() => t('tool_activity.image_generation_alt'), [t])
  const toolGallery = useMemo(
    () => prepareToolImageGallery(displayBlocks, fallbackImageAlt),
    [displayBlocks, fallbackImageAlt]
  )
  const { images: generatedImages, contentBySource } = useMemo(() => {
    const contents = !resolveImageArtifact
      ? []
      : hasProcessingAfterContent
        ? orderedRuntimeSegments.flatMap(segment =>
            segment.kind === 'content' && segment.content.includes('![') ? [segment.content] : []
          )
        : visibleContent.includes('![')
          ? [visibleContent]
          : []
    return projectAssistantMarkdownImages(toolGallery, {
      contents,
      resolveImageArtifact,
    })
  }, [
    hasProcessingAfterContent,
    orderedRuntimeSegments,
    resolveImageArtifact,
    toolGallery,
    visibleContent,
  ])
  const [areHoverActionsVisible, setAreHoverActionsVisible] = useState(false)

  const { fileChanges } = message
  const renderMessageVisualization = useMemo<AssistantMarkdownProps['renderVisualization']>(
    () => (renderVisualization ? part => renderVisualization(part, fileChanges) : undefined),
    [renderVisualization, fileChanges]
  )
  const references =
    canShowFinalArtifacts && onOpenWorkspaceFile
      ? getAssistantReferences(message.references, visibleContent, message.fileChanges)
      : []
  const showProcessingTimeline =
    !(hideSubagents && summary?.total === displayBlocks.length) &&
    shouldShowProcessingSummary &&
    (hasBlocks || isStreaming) &&
    !hasProcessingAfterContent &&
    (!usesFinalProcessingShell || isFinalProcessingExpanded)
  const processingTimeline = showProcessingTimeline
    ? processingSegments.map((segment, index) => {
        const processingPhase =
          segment.blocks.length === 0
            ? 'live'
            : usesFinalProcessingShell
              ? 'intermediate'
              : hasVisibleContent && index >= lastToolSegment
                ? 'final'
                : index < lastNarrativeSegment
                  ? 'intermediate'
                  : 'live'
        const showInterToolThinking = isStreaming && !hasVisibleContent && index === lastToolSegment
        return (
          <ToolBlocksDisplay
            key={`${segment.kind}:${segmentAnchor(segment.blocks)}`}
            blocks={segment.blocks}
            fileEditDurationsBySourceBlock={fileEditDurationsBySourceBlock}
            isStreaming={isStreaming}
            startedAt={getProcessingSummaryStartMs(message, segment.blocks, isStreaming)}
            forceExpanded={segment.kind === 'narrative'}
            processingPhase={processingPhase}
            showInterToolThinking={showInterToolThinking}
            thinkingContent={
              isStreaming && (processingPhase === 'live' || showInterToolThinking)
                ? thinkingContent
                : undefined
            }
            showSummary={segment.kind === 'tool'}
            stateKey={`${processingStateKey}:${segmentAnchor(segment.blocks)}`}
            detailStateScopeKey={processingItemScopeKey}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            onRequestUserInputSubmit={onRequestUserInputSubmit}
            onRequestUserInputIgnore={onRequestUserInputIgnore}
            onOpenAssistantPlan={onOpenAssistantPlan}
            hideSubagents={hideSubagents}
            onOpenSubagent={onOpenSubagent}
            hideRequestUserInputBlocks={hideRequestUserInputBlocks}
            hiddenRequestUserInputIds={hiddenRequestUserInputIds}
          />
        )
      })
    : null
  const renderMessageContent = (content: string, isTail: boolean) => (
    <MarkdownOutputActionContext.Provider value={interactions.onOutputAction}>
      <ReplyMarkdown
        content={contentBySource.get(content) ?? content}
        isStreaming={isStreaming}
        textBatched={isTail && textBatched}
        preserveLineBreaks={message.source?.source === 'assistant_message'}
        onOpenFile={onOpenWorkspaceFile}
        renderVisualization={renderMessageVisualization}
      />
    </MarkdownOutputActionContext.Provider>
  )
  const orderedRuntimeTimeline = hasProcessingAfterContent
    ? orderedRuntimeSegments.map((segment, segmentIndex) => {
        if (segment.kind === 'content') {
          if (!segment.content) return null
          return (
            <div
              key={`content:${segment.id}`}
              data-runtime-item-id={segment.id}
              data-message-selectable-text
              data-testid="assistant-message-content"
              data-search-region-id={segment.id}
            >
              {renderMessageContent(
                segment.content,
                segmentIndex === orderedRuntimeSegments.length - 1
              )}
            </div>
          )
        }

        const segments = orderedProcessingSegments[segmentIndex]
        return (
          <div key={`processing:${segment.id}`} className="contents">
            {segments.map((processingSegment, processingIndex) => (
              <ToolBlocksDisplay
                key={`${processingSegment.kind}:${segmentAnchor(processingSegment.blocks)}`}
                blocks={processingSegment.blocks}
                fileEditDurationsBySourceBlock={fileEditDurationsBySourceBlock}
                isStreaming={isStreaming}
                startedAt={getProcessingSummaryStartMs(
                  message,
                  processingSegment.blocks,
                  isStreaming
                )}
                forceExpanded={processingSegment.kind === 'narrative'}
                processingPhase={
                  segmentIndex === orderedRuntimeSegments.length - 1 ? 'live' : 'intermediate'
                }
                showInterToolThinking={
                  isStreaming &&
                  segmentIndex === orderedRuntimeSegments.length - 1 &&
                  processingSegment.kind === 'tool' &&
                  processingIndex === segments.length - 1
                }
                thinkingContent={
                  isStreaming && segmentIndex === orderedRuntimeSegments.length - 1
                    ? thinkingContent
                    : undefined
                }
                showSummary={processingSegment.kind === 'tool'}
                stateKey={`${processingStateKey}:ordered:${segmentAnchor(processingSegment.blocks)}`}
                detailStateScopeKey={processingItemScopeKey}
                onOpenWorkspaceFile={onOpenWorkspaceFile}
                onRequestUserInputSubmit={onRequestUserInputSubmit}
                onRequestUserInputIgnore={onRequestUserInputIgnore}
                onOpenAssistantPlan={onOpenAssistantPlan}
                hideSubagents={hideSubagents}
                onOpenSubagent={onOpenSubagent}
                hideRequestUserInputBlocks={hideRequestUserInputBlocks}
                hiddenRequestUserInputIds={hiddenRequestUserInputIds}
              />
            ))}
          </div>
        )
      })
    : null
  const lastProcessingBlock = displayBlocks.at(-1) ?? message.blocks?.at(-1)
  const processingStartedAt = runtimeTurn
    ? runtimeTurn.startedAt
    : getProcessingSummaryStartMs(message, message.blocks ?? [], false)
  // A processing segment can precede guidance and have no end time of its own.
  // Its last block's creation time is not a completion timestamp.
  const processingCompletedAt = isAssistantRunning
    ? undefined
    : runtimeTurn
      ? getMessageTimestampMs(runtimeTurn.completedAt)
      : (getMessageTimestampMs(message.completedAt) ?? lastProcessingBlock?.completedAt)
  const hasTurnDuration =
    runtimeTurn?.durationMs !== undefined ||
    (processingStartedAt !== undefined &&
      processingCompletedAt !== undefined &&
      processingCompletedAt >= processingStartedAt)
  const processingDurationLabel =
    !isAssistantRunning && !hasTurnDuration ? (
      <span>{t('processing_complete')}</span>
    ) : (
      <ProcessingDurationLabel
        startedAt={processingStartedAt}
        completedAt={processingCompletedAt}
        durationMs={isAssistantRunning ? undefined : runtimeTurn?.durationMs}
        isRunning={isAssistantRunning}
      />
    )

  return (
    <div className="min-w-0 max-w-full text-chat text-text-primary">
      <div
        className="w-full max-w-full"
        data-testid="message-hover-region"
        onPointerEnter={() => setAreHoverActionsVisible(true)}
        onPointerLeave={() => setAreHoverActionsVisible(false)}
      >
        <div className="w-full max-w-full">
          {shouldShowStoppedNotice ? (
            <div
              data-testid="assistant-stopped-notice"
              className={
                subagentLabel
                  ? 'subagent-status-line mb-2 flex w-full items-center gap-2 text-xs text-text-muted'
                  : 'mb-3 w-full pb-1 text-xs text-text-muted'
              }
            >
              {stoppedElapsedDuration
                ? t('assistant_status.stopped_after', {
                    duration: stoppedElapsedDuration,
                  })
                : t('assistant_status.stopped')}
              {subagentLabel}
            </div>
          ) : null}
          {showProcessingStatus &&
          (hasProcessingActivity || (message.status === 'failed' && hasTurnDuration)) &&
          !isCancelled &&
          !usesFinalProcessingShell ? (
            <div
              className={
                subagentLabel
                  ? 'subagent-status-line mb-2 flex w-full items-center gap-2 text-sm text-text-muted'
                  : 'mb-3 w-full pb-2 text-sm text-text-muted'
              }
              data-testid="live-processing-timeline"
            >
              <span className="shrink-0">{processingDurationLabel}</span>
              {subagentLabel}
            </div>
          ) : null}
          {usesFinalProcessingShell ? (
            <div
              className={
                subagentLabel
                  ? 'mb-2 min-w-0 w-full'
                  : isFinalProcessingExpanded
                    ? 'mb-3 min-w-0 w-full'
                    : 'mb-3 min-w-0 w-full pb-2'
              }
              data-testid="final-processing-timeline"
            >
              <div
                className={
                  subagentLabel
                    ? 'subagent-status-line flex min-w-0 items-center gap-2 text-sm text-text-muted'
                    : 'contents'
                }
              >
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="final-processing-toggle"
                  aria-expanded={isFinalProcessingExpanded}
                  className="processing-toggle flex min-h-8 shrink-0 items-center gap-1 text-sm text-text-muted hover:text-text-secondary"
                  onClick={toggleFinalProcessing}
                >
                  {processingDurationLabel}
                  <ChevronDown
                    className={`h-4 w-4 transition-transform ${isFinalProcessingExpanded ? '' : '-rotate-90'}`}
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                </ControlButton>
                {subagentLabel}
              </div>
              {isFinalProcessingExpanded ? <div className="mt-1">{processingTimeline}</div> : null}
            </div>
          ) : hasProcessingAfterContent ? (
            orderedRuntimeTimeline
          ) : (
            processingTimeline
          )}
          {mcpBlocks.map(block => (
            <Fragment key={`mcp-app:${block.id}`}>
              {interactions.renderMcpApp?.(block, message.turnId)}
            </Fragment>
          ))}
          {showProcessingStatus && shouldShowThinking && !hasVisibleContent && (
            <AssistantThinkingIndicator content={thinkingContent} />
          )}
          {generatedImages.length > 0 ? (
            <GeneratedImageGallery services={imageServices} images={generatedImages} />
          ) : null}
          {renderProjection.auth?.content === '' && !isStreaming && (
            <p className="text-sm text-text-secondary">{t('authorization_requested')}</p>
          )}
          {hasVisibleContent && !hasProcessingAfterContent ? (
            <div
              data-runtime-item-id={getLastAssistantTextItemId(message.runtimeDisplayItems)}
              data-message-selectable-text
              data-testid="assistant-message-content"
              data-search-region-id={renderProjection.finalRegion.id}
            >
              {renderMessageContent(visibleContent, true)}
            </div>
          ) : null}
          {canShowFinalArtifacts && hasVisibleContent && webSearchSources.length > 0 && (
            <WebSearchSourcesChip sources={webSearchSources} />
          )}
          {canShowFinalArtifacts && memoryCitations.length > 0 && (
            <CodexMemoryCitations citations={memoryCitations} onOpenFile={onOpenWorkspaceFile} />
          )}
          {canShowFinalArtifacts && references.length > 0 && onOpenWorkspaceFile && (
            <CodexReferenceList references={references} onOpenFile={onOpenWorkspaceFile} />
          )}
          {message.status === 'failed' && (
            <AssistantErrorCard
              error={message.error}
              errorType={message.errorType}
              errorInfo={message.errorInfo}
              rawError={hiddenErrorContent}
              message={message}
              onContinueInNewConversation={onContinueInNewConversation}
              onRetry={onRetryFailedMessage}
              onSwitchModel={onSwitchModelForFailedMessage}
            />
          )}
          {canShowFinalArtifacts &&
          message.fileChanges &&
          message.subtaskId &&
          onLoadFileChangesDiff &&
          onRevertFileChanges ? (
            <FileChangesCard
              subtaskId={message.subtaskId}
              summary={message.fileChanges}
              deviceOnline={devices.some(
                device =>
                  device.device_id === message.fileChanges?.device_id && device.status === 'online'
              )}
              onLoadDiff={onLoadFileChangesDiff}
              onRevert={onRevertFileChanges}
              onOpenReview={onOpenFileChangesReview}
              diffPreviewDisabled={
                fileChangesDiffPreviewDisabledSubtaskId === String(message.subtaskId)
              }
            />
          ) : null}
        </div>
        {message.status !== 'streaming' &&
          !isCancelled &&
          (hasVisibleContent || message.status === 'failed') && (
            <MessageHoverActions
              message={message}
              copyContent={renderProjection.auth?.content}
              forwardContent={visibleContent}
              align="left"
              visible={areHoverActionsVisible}
              onFork={onFork && (() => onFork(message))}
            />
          )}
      </div>
    </div>
  )
}

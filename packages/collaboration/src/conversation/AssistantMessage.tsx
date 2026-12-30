import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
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
import { getRuntimeMessageActiveThinking } from '@wegent/chat-core/runtime-thinking'
import { ChevronDown } from 'lucide-react'
import {
  createContext,
  Fragment,
  memo,
  use,
  useMemo,
  useState,
  useSyncExternalStore,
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

export type RenderMessageVisualization = (
  part: Parameters<NonNullable<AssistantMarkdownProps['renderVisualization']>>[0],
  fileChanges: TurnFileChangesSummary | undefined
) => ReactNode

interface AssistantMessageProps {
  imageServices: AttachmentImageServices<Attachment>
  showProcessingStatus?: boolean
  renderVisualization?: RenderMessageVisualization
  message: WorkbenchMessage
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
  onFork?: () => Promise<void> | void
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
    previousProjection =
      result.interleaved && previous
        ? { ...result, segments: retainProcessingSegments(result.segments, previous.segments) }
        : result
    return { result: previousProjection, processingSegments }
  }
}

export const BatchedAssistantMessageContext = createContext<{
  getSnapshot: () => { messages: WorkbenchMessage[]; turns: RuntimeConversationTurn[] }
  subscribe: (listener: () => void) => () => void
} | null>(null)

type ProseSource = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => string | undefined
}
const emptyProse = () => undefined
const StreamingProse = createContext<ProseSource | undefined>(undefined)
const MemoAssistantMessage = memo(AssistantMessage)

export function AssistantRow({ prose, ...props }: AssistantMessageProps & { prose?: ProseSource }) {
  return (
    <StreamingProse value={prose}>
      <MemoAssistantMessage {...props} />
    </StreamingProse>
  )
}

function MessageMarkdown(props: AssistantMarkdownProps) {
  const prose = use(StreamingProse)
  // Keep the same Markdown subtree through streaming, search and settlement.
  // Static rows never subscribe to the batch.
  const read = prose?.getSnapshot ?? emptyProse
  const content = useSyncExternalStore(prose?.subscribe ?? subscribeIdleResource, read, read)
  return <AssistantMarkdown {...props} content={content ?? props.content} />
}

export function AssistantMessage(props: AssistantMessageProps) {
  recordComponentRenderDiagnostic('assistant-message')
  const { message } = props
  // The cache changes only object identities. Any render can recompute the projection.
  const projectMessage = useMemo(createAssistantMessageProjector, [])
  const { result, processingSegments } = projectMessage(message)
  const thinkingContent =
    !props.isHistoricalTurn && !isCancelledAssistantMessage(message)
      ? getRuntimeMessageActiveThinking(message)
      : ''
  return (
    <AssistantMessageContent
      {...props}
      renderProjection={result}
      processingSegments={processingSegments}
      thinkingContent={thinkingContent}
    />
  )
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
      <MessageMarkdown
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
  const turnCompletedAt = runtimeTurn ? getMessageTimestampMs(runtimeTurn.completedAt) : undefined
  const processingCompletedAt = runtimeTurn
    ? isAssistantRunning
      ? undefined
      : turnCompletedAt
    : isAssistantRunning
      ? undefined
      : (getMessageTimestampMs(message.completedAt) ??
        lastProcessingBlock?.completedAt ??
        lastProcessingBlock?.createdAt)
  const hasTurnDuration =
    runtimeTurn?.durationMs !== undefined ||
    (processingStartedAt !== undefined &&
      turnCompletedAt !== undefined &&
      turnCompletedAt >= processingStartedAt)
  const processingDurationLabel =
    !isAssistantRunning && runtimeTurn && !hasTurnDuration ? (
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
              onFork={onFork}
            />
          )}
      </div>
    </div>
  )
}

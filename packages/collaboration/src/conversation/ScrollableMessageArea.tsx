import { ArrowDown } from 'lucide-react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from '../controls/ScrollArea'
import { Button as ControlButton } from '../markdown/Button'

import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { useConversationTranslation } from './ConversationTranslation'

import { ConversationHistoryBoundary } from './ConversationHistoryBoundary'
import { MessageList } from './MessageList'
import { MessageTurnNavigation } from './MessageTurnNavigation'

import { getInitialDistanceFromBottomPx } from './conversationScrollGeometry'
import { getConversationScrollSnapshot } from './conversationViewportCache'
import type { ScrollableMessageAreaProps } from './scrollableMessageTypes'
import { useConversationScrollController } from './useConversationScrollController'
import { useConversationSearchTarget } from './useConversationSearchTarget'
import { findLayoutResizingHost, onLayoutResizingSettled } from '../layoutResizing'
export const ScrollableMessageArea = memo(function ScrollableMessageArea(
  props: ScrollableMessageAreaProps
) {
  return <ScrollableMessagePaneContent {...props} />
})

function ScrollableMessagePaneContent({
  userMessageServices,
  virtualize = true,
  useContentVisibility,
  onVirtualMeasurement,
  renderVisualization,
  showProcessingStatus,
  messages,
  timelineItem,
  renderGapAfterMessage,
  renderActivityResult,
  turns,
  loading = false,
  historyError,
  isWaitingForAssistant = false,
  waitingIndicatorStyle,
  animatedUserMessage,
  hasMoreBefore = false,
  beforeCursor,
  loadingMoreBefore = false,
  historyLoadingMode = 'automatic',
  turnNavigation,
  loadedTranscriptRanges,
  className,
  scrollerClassName,
  contentClassName,
  messageListClassName,
  layoutRevision,
  contentFooter,
  contentFooterClassName,
  stickyFooter,
  stickyFooterClassName,
  scrollButtonClassName,
  scrollTestId = 'chat-message-scroll-area',
  overlayScrollbar = false,
  externalScrollRef,
  externalScrollInteractionRef,
  turnNavigationPortalTarget,
  conversationKey,
  devices,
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
  canEditLastUserMessage,
  onForkMessage,
  hideRequestUserInputBlocks,
  hiddenRequestUserInputIds,
  onShareSelectionAsIssue,
  onAddSelectionToConversation,
  onAskSelectionInSidebar,
  onFillSelectionToAnswer,
  autoScrollSuspended = false,
  searchTarget,
  messageTarget,
  searchNavigationPaused = false,
  onSearchNavigationFailure,
  onLoadMoreBefore,
  onLoadTurnNavigationItem,
  onRequestTurnNavigation,
  onLoadTranscriptGap,
  initialScrollPosition = 'restore',
}: ScrollableMessageAreaProps) {
  const { t, translate } = useConversationTranslation()
  const [historyControlsTarget, setHistoryControlsTarget] = useState<HTMLDivElement | null>(null)
  const internalScrollbarRef = useRef<HTMLDivElement>(null)
  const useOverlayScrollbar = overlayScrollbar && !externalScrollRef
  const scrollInteractionRef =
    externalScrollInteractionRef ?? (useOverlayScrollbar ? internalScrollbarRef : undefined)
  const {
    internalScrollRef,
    scrollRef,
    scrollViewport,
    contentRef,
    bindContentRef,
    stickyFooterRef,
    contentFooterRef,
    scrollTailHeight,
    virtualizerRef,
    currentScrollKey,
    showScrollButton,
    turnNavigationLoading,
    turnNavigationTargetMessageId,
    handleTurnNavigationScrollTargetChange,
    handleTurnNavigationLoadStateChange,
    handleVirtualLayoutChange,
    handleScrollToBottom,
    preserveScrollPositionForNextLayout,
    prepareForHistoryPrepend,
    preserveUserMessagePosition,
    renderTranscriptGapAfterMessage,
    onVirtualScrollAdjustment,
    hasReaderAnchor,
    captureNativeScrollRange,
    virtualAnchorToEnd,
    virtualAnchor,
    virtualScrollAdjustmentEnabled,
  } = useConversationScrollController({
    messages,
    externalScrollRef,
    externalScrollInteractionRef: scrollInteractionRef,
    loading,
    isWaitingForAssistant,
    conversationKey,
    onLoadTranscriptGap,
    loadedTranscriptRanges,
    autoScrollSuspended,
    initialScrollPosition,
    messageTarget,
  })
  // The composer is a sticky overlay inside the scroller, so its height is part of
  // the viewport that the turn navigation must stay out of.
  const hasStickyFooter = Boolean(stickyFooter)
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(0)
  useLayoutEffect(() => {
    const footer = stickyFooterRef.current
    const measure = () => setComposerOverlayHeight(footer?.offsetHeight ?? 0)
    measure()
    if (!footer || typeof ResizeObserver === 'undefined') return
    let cancelSettle: (() => void) | null = null
    const observer = new ResizeObserver(() => {
      const resizingHost = findLayoutResizingHost(footer)
      if (resizingHost) {
        if (!cancelSettle) {
          cancelSettle = onLayoutResizingSettled(
            resizingHost,
            () => {
              cancelSettle = null
              measure()
            },
            { staggerFrame: true }
          )
        }
        return
      }
      measure()
    })
    observer.observe(footer)
    return () => {
      cancelSettle?.()
      cancelSettle = null
      observer.disconnect()
    }
  }, [hasStickyFooter, stickyFooterRef])

  const hasMessages = messages.length > 0
  const firstMessage = messages[0]
  const firstAssistantMessage = messages.find(message => message.role === 'assistant')
  // Cached items may stay unchanged while native pagination advances through an opaque cursor.
  const historyBoundaryKey = JSON.stringify([
    beforeCursor,
    loadedTranscriptRanges?.[0]?.start,
    firstMessage?.id,
    firstAssistantMessage?.id,
    firstAssistantMessage?.runtimeDisplayItems?.[0]?.id,
    firstAssistantMessage?.blocks?.[0]?.id,
  ])
  const prepareHistory = useCallback(
    (automatic: boolean) => {
      if (automatic) prepareForHistoryPrepend()
      else preserveScrollPositionForNextLayout()
    },
    [prepareForHistoryPrepend, preserveScrollPositionForNextLayout]
  )
  // Initial virtual positioning belongs to the list mount, not subsequent search scrolling.
  const initialDistanceFromBottomPx = useMemo(
    () =>
      hasMessages && initialScrollPosition === 'restore'
        ? getInitialDistanceFromBottomPx(currentScrollKey)
        : 0,
    [currentScrollKey, hasMessages, initialScrollPosition]
  )
  const renderMessageGap = useCallback<
    NonNullable<ScrollableMessageAreaProps['renderGapAfterMessage']>
  >(
    (message, nextMessage) => {
      const transcriptGap = renderTranscriptGapAfterMessage?.(message, nextMessage)
      const customGap = renderGapAfterMessage?.(message, nextMessage)
      if (!transcriptGap) return customGap
      if (!customGap) return transcriptGap
      return (
        <>
          {transcriptGap}
          {customGap}
        </>
      )
    },
    [renderTranscriptGapAfterMessage, renderGapAfterMessage]
  )
  useConversationSearchTarget({
    target: searchTarget,
    navigationPaused: searchNavigationPaused,
    contentRef,
    scrollRef,
    interactionRef: scrollInteractionRef,
    onNavigationTargetChange: handleTurnNavigationScrollTargetChange,
    onNavigationFailure: onSearchNavigationFailure,
  })
  const openingTarget = messageTarget === 'latest' ? undefined : messageTarget
  const scrollToBottomButton = showScrollButton ? (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="scroll-to-bottom-button"
      onClick={() => {
        openingTarget?.onJumpToLatest?.()
        handleScrollToBottom()
      }}
      className={cn(
        'absolute bottom-4 left-1/2 z-10 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface text-text-primary shadow-sm hover:bg-muted',
        scrollButtonClassName
      )}
      aria-label={t('workbench.scroll_to_bottom')}
    >
      <ArrowDown className="h-4 w-4" />
    </ControlButton>
  ) : null

  const scrollerBody = (
    <>
      <div
        ref={bindContentRef}
        data-testid={`${scrollTestId}-content`}
        className={cn(
          'min-w-0 [overflow-anchor:none]',
          'flex flex-1 shrink-0 flex-col',
          contentClassName
        )}
      >
        {messages.length === 0 &&
        !timelineItem &&
        !(isWaitingForAssistant && waitingIndicatorStyle === 'dots') ? (
          loading ? (
            <div
              data-testid="chat-loading-state"
              className="flex min-h-full items-center justify-center px-6 py-16 text-center text-sm text-text-muted"
            >
              {t('workbench.loading_conversation')}
            </div>
          ) : historyError ? (
            historyError
          ) : (
            <div
              data-testid="chat-empty-state"
              className="flex min-h-full flex-col items-center justify-center px-6 py-16 text-center"
            >
              <h2 className="text-sm font-medium text-text-primary">
                {t('workbench.empty_conversation_title')}
              </h2>
              <p className="mt-2 max-w-sm text-xs leading-5 text-text-muted">
                {t('workbench.empty_conversation_description')}
              </p>
            </div>
          )
        ) : (
          <>
            {historyError}
            <ConversationHistoryBoundary
              key={`history:${currentScrollKey ?? 'keyless-conversation'}`}
              boundaryKey={historyBoundaryKey}
              hasMore={hasMoreBefore}
              externalViewport={!!externalScrollRef}
              loading={loading || loadingMoreBefore}
              failed={Boolean(historyError)}
              suspended={autoScrollSuspended}
              manual={historyLoadingMode === 'manual'}
              controlsTarget={historyControlsTarget}
              viewport={scrollViewport}
              onPrepare={prepareHistory}
              onLoad={onLoadMoreBefore}
            />
            <MessageList
              timelineItem={timelineItem}
              userMessageServices={userMessageServices}
              virtualize={virtualize}
              useContentVisibility={useContentVisibility}
              onVirtualMeasurement={onVirtualMeasurement}
              renderVisualization={renderVisualization}
              showProcessingStatus={showProcessingStatus}
              key={currentScrollKey ?? 'keyless-conversation'}
              messages={messages}
              turns={turns}
              onBeforeUserMessageToggle={preserveUserMessagePosition}
              onVirtualLayoutChange={handleVirtualLayoutChange}
              scrollElementRef={scrollRef}
              initialDistanceFromBottomPx={initialDistanceFromBottomPx}
              className={messageListClassName}
              layoutRevision={layoutRevision}
              conversationKey={conversationKey}
              forceVirtualMessageId={
                searchTarget?.messageId ??
                turnNavigationTargetMessageId ??
                (currentScrollKey
                  ? getConversationScrollSnapshot(currentScrollKey)?.anchor?.messageId
                  : null)
              }
              searchMessageId={searchTarget?.messageId}
              isWaitingForAssistant={isWaitingForAssistant}
              waitingIndicatorStyle={waitingIndicatorStyle}
              animatedUserMessage={animatedUserMessage}
              disableContentVisibility={turnNavigationLoading}
              devices={devices}
              onContinueInNewConversation={onContinueInNewConversation}
              onRetryFailedMessage={onRetryFailedMessage}
              onSwitchModelForFailedMessage={onSwitchModelForFailedMessage}
              onLoadFileChangesDiff={onLoadFileChangesDiff}
              onRevertFileChanges={onRevertFileChanges}
              onOpenFileChangesReview={onOpenFileChangesReview}
              fileChangesDiffPreviewDisabledSubtaskId={fileChangesDiffPreviewDisabledSubtaskId}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
              onOpenLocalSkillFile={onOpenLocalSkillFile}
              onRequestUserInputSubmit={onRequestUserInputSubmit}
              onRequestUserInputIgnore={onRequestUserInputIgnore}
              onOpenAssistantPlan={onOpenAssistantPlan}
              onOpenSubagent={onOpenSubagent}
              onEditLastUserMessage={onEditLastUserMessage}
              canEditLastUserMessage={canEditLastUserMessage}
              onForkMessage={onForkMessage}
              hideRequestUserInputBlocks={hideRequestUserInputBlocks}
              hiddenRequestUserInputIds={hiddenRequestUserInputIds}
              onShareSelectionAsIssue={onShareSelectionAsIssue}
              onAddSelectionToConversation={onAddSelectionToConversation}
              onAskSelectionInSidebar={onAskSelectionInSidebar}
              onFillSelectionToAnswer={onFillSelectionToAnswer}
              virtualAnchorToEnd={virtualAnchorToEnd}
              virtualAnchor={virtualAnchor}
              virtualScrollAdjustmentEnabled={virtualScrollAdjustmentEnabled}
              virtualizerRef={virtualizerRef}
              scrollTailHeight={scrollTailHeight}
              onVirtualScrollAdjustment={onVirtualScrollAdjustment}
              hasReaderAnchor={hasReaderAnchor}
              onNativeScrollRange={captureNativeScrollRange}
              renderGapAfterMessage={renderMessageGap}
              renderActivityResult={renderActivityResult}
            />
            {contentFooter ? (
              <div
                ref={contentFooterRef}
                data-testid={`${scrollTestId}-content-footer`}
                className={contentFooterClassName}
              >
                {contentFooter}
              </div>
            ) : null}
          </>
        )}
      </div>
      {stickyFooter ? (
        <div
          ref={stickyFooterRef}
          data-testid={`${scrollTestId}-sticky-footer`}
          className={cn('sticky bottom-0 z-10 w-full shrink-0', stickyFooterClassName)}
        >
          <div className="relative h-0">{scrollToBottomButton}</div>
          {stickyFooter}
        </div>
      ) : null}
    </>
  )

  return (
    <div ref={setHistoryControlsTarget} className={cn('relative min-h-0 flex-1', className)}>
      {turnNavigationLoading && (
        <div
          className="pointer-events-none absolute left-1/2 top-5 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-background/95 px-3 py-1.5 text-xs font-medium text-text-secondary shadow-[0_8px_22px_rgba(15,23,42,0.12)]"
          data-testid="message-turn-navigation-loading"
        >
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary opacity-80" />
          <span>{t('message_navigation.loading_target')}</span>
        </div>
      )}
      {useOverlayScrollbar ? (
        <ScrollArea type="auto" className="relative flex h-full min-h-0 flex-col">
          <ScrollAreaViewport
            ref={internalScrollRef}
            data-testid={scrollTestId}
            data-scroll-origin="top"
            className={cn(
              'relative flex h-full min-h-0 min-w-0 flex-1 flex-col !overflow-x-hidden scrollbar-none [overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
              scrollerClassName
            )}
          >
            <ScrollAreaContent className="relative flex min-h-full w-full min-w-0 shrink-0 grow flex-col p-0">
              {scrollerBody}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollAreaScrollbar
            ref={internalScrollbarRef}
            orientation="vertical"
            data-testid={`${scrollTestId}-scrollbar`}
            className="workbench-scrollbar !bottom-[3px] !right-[3px] !top-[3px] z-20 w-2 p-0"
          >
            <ScrollAreaThumb className="workbench-scrollbar-thumb relative flex-1 rounded-full" />
          </ScrollAreaScrollbar>
        </ScrollArea>
      ) : (
        <div
          ref={internalScrollRef}
          data-testid={scrollTestId}
          data-scroll-origin="top"
          className={cn(
            'h-full overflow-y-auto [overflow-anchor:none]',
            'flex flex-col',
            scrollerClassName
          )}
        >
          {scrollerBody}
        </div>
      )}
      <MessageTurnNavigation
        messageTarget={openingTarget}
        key={currentScrollKey ?? 'keyless-conversation'}
        translate={translate}
        messages={messages}
        turnNavigation={turnNavigation}
        scrollRef={scrollRef}
        interactionRef={scrollInteractionRef}
        contentRef={contentRef}
        onLoadTurnNavigationItem={onLoadTurnNavigationItem}
        onRequestTurnNavigation={onRequestTurnNavigation}
        onNavigationLoadStateChange={handleTurnNavigationLoadStateChange}
        onNavigationScrollTargetChange={handleTurnNavigationScrollTargetChange}
        portalTarget={turnNavigationPortalTarget}
        bottomInsetPx={composerOverlayHeight}
      />
      {!stickyFooter ? scrollToBottomButton : null}
    </div>
  )
}

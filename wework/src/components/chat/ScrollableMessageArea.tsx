import type { McpAppConversationServices } from '@/api/mcpApps'
import {
  ScrollableMessageArea as SharedScrollableMessageArea,
  type ScrollableMessageAreaProps,
} from '@wegent/collaboration/conversation'
import { useDeferredValue, useMemo, useState, type RefObject } from 'react'
import type {
  RuntimeTranscriptSearchMatch,
  RuntimeTranscriptSearchResponse,
} from '@wegent/chat-core/runtime'
import type {
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import { DesktopToolServices } from './DesktopToolServices'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'
import { useConversationSnapshot, type LiveTranscript } from './useConversationSnapshot'
import { ConversationFindBar } from './ConversationFindBar'
import { useConversationFind, type ConversationFindController } from './useConversationFind'
import {
  useDesktopConversationPresentation,
  type DesktopConversationPresentationProp,
} from './useDesktopConversationPresentation'

type SearchableMessageAreaProps = Omit<
  ScrollableMessageAreaProps,
  DesktopConversationPresentationProp
> & {
  transcript?: LiveTranscript
  mcpApp?: McpAppConversationServices
  imageTarget?: { deviceId: string; workspacePath: string } | null
  trackAssistantMessageCopy?: boolean
  virtualize?: boolean
  transcriptError?: string | null
  onSearchTranscript?: (
    query: string,
    signal: AbortSignal
  ) => Promise<RuntimeTranscriptSearchResponse>
  onEnsureSearchMatch?: (match: RuntimeTranscriptSearchMatch, signal: AbortSignal) => Promise<void>
  searchPage?: {
    messages: WorkbenchMessage[]
    turns: RuntimeConversationTurn[]
    hasMoreBefore?: boolean
    hasMoreAfter?: boolean
    loadingMoreBefore?: boolean
    loadingMoreAfter?: boolean
    loadError?: string | null
  } | null
  onLoadSearchContext?: (direction: 'before' | 'after') => Promise<void>
  onReleaseSearchPage?: () => void
  onRetryTranscript?: () => void
  searchActive?: boolean
  findController?: ConversationFindController
  findSurfaceRef?: RefObject<HTMLElement | null>
  showFindBar?: boolean
}

type SearchableMessageAreaBaseProps = Omit<SearchableMessageAreaProps, 'findController'>
type ScrollableMessageAreaContentProps = SearchableMessageAreaBaseProps & {
  find: ConversationFindController
}

// Subscribe below the tool providers and search controls when only the transcript needs deltas.
function TranscriptMessages({
  transcript,
  ...props
}: ScrollableMessageAreaProps & { transcript?: LiveTranscript }) {
  const snapshot = useConversationSnapshot(transcript)
  return <SharedScrollableMessageArea {...props} {...snapshot} />
}

function ScrollableMessageAreaWithFind({
  transcript,
  transcriptError,
  onSearchTranscript,
  onEnsureSearchMatch,
  searchPage,
  onReleaseSearchPage,
  searchActive = false,
  findSurfaceRef,
  ...props
}: SearchableMessageAreaBaseProps) {
  const find = useConversationFind(
    {
      ...props,
      transcript,
      searchMessages: searchPage?.messages,
      transcriptError,
      onSearchTranscript,
      onEnsureSearchMatch,
      onReleaseSearchPage,
      findSurfaceRef,
    },
    searchActive
  )
  return (
    <ScrollableMessageAreaContent
      {...props}
      transcript={transcript}
      transcriptError={transcriptError}
      onSearchTranscript={onSearchTranscript}
      onEnsureSearchMatch={onEnsureSearchMatch}
      searchPage={searchPage}
      onReleaseSearchPage={onReleaseSearchPage}
      searchActive={searchActive}
      findSurfaceRef={findSurfaceRef}
      find={find}
    />
  )
}

function ScrollableMessageAreaContent({
  transcript,
  mcpApp,
  imageTarget,
  trackAssistantMessageCopy,
  virtualize,
  transcriptError,
  searchPage,
  onLoadSearchContext,
  onRetryTranscript,
  find,
  showFindBar = true,
  ...props
}: ScrollableMessageAreaContentProps) {
  delete props.searchActive
  delete props.findSurfaceRef
  delete props.onSearchTranscript
  delete props.onEnsureSearchMatch
  delete props.onReleaseSearchPage
  const { t } = useTranslation('chat')
  const { t: commonT } = useTranslation('common')
  const [browsing, setBrowsing] = useState<{ query: string; selection: object } | null>(null)
  const searchTarget = useDeferredValue(find.searchTarget)
  const visibleSearchPage = find.open && searchTarget?.source === 'page' ? searchPage : null
  const browsingContext =
    browsing?.selection === find.navigationRequest && browsing?.query === find.query
  const loadSearchContext = (direction: 'before' | 'after') => {
    setBrowsing({ query: find.query, selection: find.navigationRequest })
    // The hook preserves the page and exposes a retryable load error.
    void onLoadSearchContext?.(direction).catch(() => {})
  }
  // Pane messages retain the user references when only assistant text or tools change.
  const presentation = useDesktopConversationPresentation(
    visibleSearchPage?.messages ?? props.messages
  )
  // While find is open it owns the subscription and shares the same revision with the list.
  const selected = visibleSearchPage ?? find.liveSnapshot
  const historyError = useMemo(
    () =>
      visibleSearchPage ? (
        visibleSearchPage.loadError ? (
          <p role="alert" className="px-6 py-4 text-center text-sm text-text-secondary">
            {t('history.load_failed')}
          </p>
        ) : undefined
      ) : transcriptError ? (
        <div
          role="alert"
          data-testid="runtime-transcript-error"
          className="mx-auto flex max-w-3xl items-start gap-3 px-6 py-8 text-sm"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium">{t('history.load_failed')}</p>
            <p className="mt-1 break-words text-xs text-text-secondary">{transcriptError}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            data-testid="runtime-transcript-retry"
            onClick={onRetryTranscript}
            disabled={!onRetryTranscript || props.loading}
          >
            {t('history.retry')}
          </Button>
        </div>
      ) : (
        props.historyError
      ),
    [visibleSearchPage, transcriptError, onRetryTranscript, props.loading, props.historyError, t]
  )
  return (
    <DesktopToolServices
      imageTarget={imageTarget}
      mcpApp={mcpApp}
      trackAssistantMessageCopy={trackAssistantMessageCopy}
    >
      <TranscriptMessages
        transcript={selected ? undefined : transcript}
        {...props}
        {...presentation}
        messages={selected?.messages ?? props.messages}
        turns={selected?.turns ?? props.turns}
        conversationKey={
          visibleSearchPage ? `${props.conversationKey ?? ''}:find` : props.conversationKey
        }
        hasMoreBefore={visibleSearchPage ? visibleSearchPage.hasMoreBefore : props.hasMoreBefore}
        beforeCursor={visibleSearchPage ? undefined : props.beforeCursor}
        historyLoadingMode={find.open ? 'manual' : props.historyLoadingMode}
        loadingMoreBefore={
          visibleSearchPage
            ? visibleSearchPage.loadingMoreBefore || visibleSearchPage.loadingMoreAfter
            : props.loadingMoreBefore
        }
        onLoadMoreBefore={
          visibleSearchPage
            ? onLoadSearchContext && (() => loadSearchContext('before'))
            : props.onLoadMoreBefore
        }
        timelineItem={visibleSearchPage ? undefined : props.timelineItem}
        renderGapAfterMessage={visibleSearchPage ? undefined : props.renderGapAfterMessage}
        contentFooter={
          visibleSearchPage ? (
            visibleSearchPage.hasMoreAfter ? (
              <div className="flex justify-center px-4 py-4">
                <Button
                  variant="outline"
                  data-testid="load-newer-runtime-transcript-button"
                  className="min-h-11 text-xs"
                  disabled={
                    visibleSearchPage.loadingMoreBefore ||
                    visibleSearchPage.loadingMoreAfter ||
                    !onLoadSearchContext
                  }
                  onClick={() => loadSearchContext('after')}
                >
                  {visibleSearchPage.loadingMoreAfter
                    ? commonT('workbench.loading_older_messages')
                    : commonT('workbench.load_newer_messages')}
                </Button>
              </div>
            ) : null
          ) : (
            props.contentFooter
          )
        }
        loadedTranscriptRanges={visibleSearchPage ? undefined : props.loadedTranscriptRanges}
        turnNavigation={visibleSearchPage ? [] : props.turnNavigation}
        searchTarget={searchTarget}
        onSearchNavigationFailure={find.reportNavigationFailure}
        searchNavigationPaused={
          find.queryPending || searchTarget !== find.searchTarget || !find.open || browsingContext
        }
        autoScrollSuspended={props.autoScrollSuspended || find.open || searchTarget !== null}
        historyError={historyError}
        virtualize={virtualize ?? presentation.virtualize}
      />
      {showFindBar ? <ConversationFindBar find={find} /> : null}
    </DesktopToolServices>
  )
}

export function ScrollableMessageArea({ findController, ...props }: SearchableMessageAreaProps) {
  if (findController) return <ScrollableMessageAreaContent {...props} find={findController} />
  return <ScrollableMessageAreaWithFind {...props} />
}

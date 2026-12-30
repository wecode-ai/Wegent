import { useCallback, useId, useMemo, useState, useSyncExternalStore, type RefObject } from 'react'
import {
  createTranscriptSearchResource,
  createMatchHydrationResource,
  type MatchHydration,
  type ConversationSearchScope,
} from './conversationSearchResources'
import {
  createConversationSearchInput,
  type ConversationSearchRequest as SearchRequest,
} from './conversationSearchInput'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useDeadlineExpired } from '@wegent/collaboration/clock'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { useWorkbenchPaneHost } from '@/components/layout/workbenchPanePresentation'
import type {
  ConversationSearchTarget,
  ScrollableMessageAreaProps,
} from '@wegent/collaboration/conversation'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import type {
  RuntimeTranscriptSearchMatch,
  RuntimeTranscriptSearchResponse,
} from '@wegent/chat-core/runtime'
import {
  isConversationDiagnosticsEnabled,
  recordConversationDiagnostic,
} from '@wegent/collaboration/conversation/conversationDiagnostics'
import { useConversationSnapshot, type LiveTranscript } from './useConversationSnapshot'
import { useTranslation } from '@/hooks/useTranslation'
import { getPlatform } from '@/lib/platform'
import {
  CONVERSATION_FIND_OPENED_EVENT,
  EMBEDDED_BROWSER_FIND_OPENED_EVENT,
} from '@/lib/embedded-browser'
import { isImeComposingEvent } from '@/lib/ime'
import {
  conversationMatchKey,
  conversationReplyQuestions,
  deduplicateConversationSearchIndex,
  findConversationMatches,
  mergeConversationMatches,
  resolveConversationMatch,
} from './conversationSearch'

type SearchResult = ReturnType<typeof mergeConversationMatches>
type SearchSnapshot = { request: SearchRequest; result: SearchResult }
type Selection = { index: number }
type SearchTarget = NonNullable<ReturnType<typeof resolveConversationMatch>> & {
  query: string
  matchCounts: ReadonlyMap<string, number>
}
type Hydration = {
  request: SearchRequest
  selection: Selection
  key: string
  status: 'pending' | 'done' | 'failed' | 'unresolved'
}
type HydrationRequest = Omit<Hydration, 'status'> & {
  conversationKey: ConversationSearchScope
  match: RuntimeTranscriptSearchMatch
  load?: MatchHydration
}
type LocationFailure = { request: SearchRequest; selection: Selection; key: string }

const EMPTY_RESULT: SearchResult = { matches: [], totalMatches: 0, isCapped: false }

function sameSearchResult(left: SearchResult, right: SearchResult) {
  if (left === right) return true
  return (
    left.totalMatches === right.totalMatches &&
    left.isCapped === right.isCapped &&
    left.matches.length === right.matches.length &&
    left.matches.every((match, index) => {
      const other = right.matches[index]
      return (
        conversationMatchKey(match) === conversationMatchKey(other) &&
        match.messageId === other.messageId &&
        match.occurrence === other.occurrence &&
        match.regionId === other.regionId &&
        match.range?.start === other.range?.start &&
        match.range?.end === other.range?.end &&
        match.cursor === other.cursor &&
        match.replyQuestions?.length === other.replyQuestions?.length &&
        (match.replyQuestions?.every(
          (question, index) => question === other.replyQuestions?.[index]
        ) ??
          true)
      )
    })
  )
}

function sameSearchTarget(left: SearchTarget | null, right: SearchTarget | null) {
  if (left === right) return true
  return Boolean(
    left &&
    right &&
    left.query === right.query &&
    left.messageId === right.messageId &&
    left.occurrence === right.occurrence &&
    left.regionId === right.regionId &&
    left.range?.start === right.range?.start &&
    left.range?.end === right.range?.end &&
    left.source === right.source &&
    left.matchCounts.size === right.matchCounts.size &&
    [...left.matchCounts].every(([id, count]) => right.matchCounts.get(id) === count)
  )
}

export function useConversationFind(
  props: Pick<
    ScrollableMessageAreaProps,
    | 'conversationKey'
    | 'messages'
    | 'loading'
    | 'loadingMoreBefore'
    | 'loadedTranscriptRanges'
    | 'hasMoreBefore'
    | 'onLoadMoreBefore'
    | 'onLoadTranscriptGap'
  > & {
    transcript?: LiveTranscript
    onReleaseSearchPage?: () => void
    transcriptError?: string | null
    searchMessages?: WorkbenchMessage[]
    onSearchTranscript?: (
      query: string,
      signal: AbortSignal
    ) => Promise<RuntimeTranscriptSearchResponse>
    onEnsureSearchMatch?: (
      match: RuntimeTranscriptSearchMatch,
      signal: AbortSignal
    ) => Promise<void>
    findSurfaceRef?: RefObject<HTMLElement | null>
    requireFindFocus?: boolean
    shortcutsActive?: boolean
  },
  active: boolean
) {
  const { findSurfaceRef, requireFindFocus, shortcutsActive = true } = props
  const [conversationKey, setConversationKey] = useState(props.conversationKey)
  const [open, setOpen] = useState(false)
  const ownerId = useId()
  const paneHost = useWorkbenchPaneHost()
  const visible = open && active && shortcutsActive
  const liveSnapshot = useConversationSnapshot(visible ? props.transcript : undefined)
  // Keep the last message set for the hidden search. The list subscribes independently
  // until the pane regains focus, then search catches up with the current transcript.
  const [pausedSnapshot, setPausedSnapshot] = useState<{
    messages: WorkbenchMessage[]
    searchMessages?: WorkbenchMessage[]
    loading?: boolean
  } | null>(null)
  const paused = open && active && !shortcutsActive && conversationKey === props.conversationKey
  const snapshot = paused
    ? (pausedSnapshot ?? {
        messages: props.transcript?.readDisplaySnapshot().messages ?? props.messages,
        searchMessages: props.searchMessages,
        loading: props.loading,
      })
    : null
  if (snapshot !== pausedSnapshot) setPausedSnapshot(snapshot)
  const messages = snapshot?.messages ?? liveSnapshot?.messages ?? props.messages
  const { searchMessages, loading } = snapshot ?? props
  const input = useMemo(
    () => createConversationSearchInput(props.conversationKey),
    [props.conversationKey]
  )
  const releaseSearchPage = props.onReleaseSearchPage
  const subscribeInput = useCallback(
    (listener: () => void) =>
      visible
        ? input.subscribeActive(listener, releaseSearchPage)
        : input.subscribe(listener, paused ? undefined : releaseSearchPage),
    [input, visible, paused, releaseSearchPage]
  )
  const { request: searchRequest, completed: completedRequest } = useSyncExternalStore(
    subscribeInput,
    input.getSnapshot,
    input.getSnapshot
  )
  const [publishedSnapshot, setPublishedSnapshot] = useState<SearchSnapshot>({
    request: searchRequest,
    result: EMPTY_RESULT,
  })
  const [hydrationRequest, setHydrationRequest] = useState<HydrationRequest | null>(null)
  const [locationFailure, setLocationFailure] = useState<LocationFailure | null>(null)
  const [focusRequest, setFocusRequest] = useState(0)
  const [selected, setSelected] = useState<Selection>({ index: 0 })
  const [navigationTarget, setNavigationTarget] = useState<{
    selection: Selection
    target: SearchTarget | null
  }>({ selection: selected, target: null })
  const [focusOwner, setFocusOwner] = useState(() => ({
    conversationKey: props.conversationKey,
    element: null as HTMLElement | null,
  }))
  const { query } = searchRequest
  if (conversationKey !== props.conversationKey) {
    const request = searchRequest
    setConversationKey(props.conversationKey)
    setFocusOwner({ conversationKey: props.conversationKey, element: null })
    setOpen(false)
    setPublishedSnapshot({ request, result: EMPTY_RESULT })
    setHydrationRequest(null)
    setLocationFailure(null)
    setFocusRequest(0)
    setSelected({ index: 0 })
  }
  const hasQuery = Boolean(query.trim())
  const queryPending = hasQuery && searchRequest !== completedRequest
  const enabled = open && active && hasQuery
  const { onSearchTranscript, onEnsureSearchMatch } = props
  const indexReady = open && active && Boolean(completedRequest.query.trim()) && !loading
  const { i18n } = useTranslation('common')
  const searchIndex = useMemo(() => {
    if (!indexReady) return []
    return measureSearch('search-index', { messageCount: messages.length }, () => {
      const pageMessages = searchMessages ?? []
      const liveReplies = conversationReplyQuestions(messages)
      const pageReplies = conversationReplyQuestions(pageMessages)
      return deduplicateConversationSearchIndex(
        [
          ...messages.map(message => ({ message, source: undefined })),
          ...(onSearchTranscript
            ? []
            : pageMessages.map(message => ({ message, source: 'page' as const }))),
        ].map(({ message, ...source }) => {
          const replyQuestions = (source.source === 'page' ? pageReplies : liveReplies).get(
            message.id
          )
          return {
            messageId: message.id,
            message,
            replyQuestions,
            ...source,
          }
        }),
        i18n.language
      )
    })
  }, [indexReady, onSearchTranscript, messages, searchMessages, i18n.language])
  const transcriptSource = useMemo(
    () =>
      createTranscriptSearchResource(conversationKey, completedRequest.query, onSearchTranscript),
    [conversationKey, completedRequest, onSearchTranscript]
  )
  const remoteSearch = useSyncExternalStore(
    enabled && !queryPending
      ? (transcriptSource?.subscribe ?? subscribeIdleResource)
      : subscribeIdleResource,
    transcriptSource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )

  // Keep an in-flight reply in the resource, but defer matching and page loads until focus returns.
  const deferMatching = queryPending || (paused && publishedSnapshot.request !== completedRequest)
  const candidateResult = useMemo(() => {
    if (!indexReady || deferMatching) return null
    if (onSearchTranscript && remoteSearch.status !== 'ready') return null
    return measureSearch(
      'search-match',
      { queryLength: completedRequest.query.length, messageCount: searchIndex.length },
      () =>
        mergeConversationMatches(
          findConversationMatches(searchIndex, completedRequest.query),
          searchIndex,
          completedRequest.query,
          onSearchTranscript ? remoteSearch.data : undefined
        )
    )
  }, [indexReady, deferMatching, onSearchTranscript, remoteSearch, completedRequest, searchIndex])
  const resultChanged = useMemo(
    () => candidateResult && !sameSearchResult(publishedSnapshot.result, candidateResult),
    [publishedSnapshot.result, candidateResult]
  )
  if (candidateResult && (publishedSnapshot.request !== completedRequest || resultChanged)) {
    setPublishedSnapshot({ request: completedRequest, result: candidateResult })
  }
  const searchResult = enabled ? publishedSnapshot.result : EMPTY_RESULT
  const { matches, totalMatches, isCapped } = searchResult
  const index = selected.index < matches.length ? selected.index : 0
  if (selected.index !== index) setSelected({ index })
  const { match, matchKey } = useMemo(() => {
    const match = matches[index]
    return { match, matchKey: match ? conversationMatchKey(match) : '' }
  }, [matches, index])
  const resolvedMatch = useMemo(
    () =>
      match
        ? resolveConversationMatch(match, messages, publishedSnapshot.request.query, searchMessages)
        : null,
    [match, messages, searchMessages, publishedSnapshot.request]
  )
  const hydrationEnabled =
    enabled && !queryPending && publishedSnapshot.request === completedRequest
  const sameHydrationScope =
    hydrationRequest?.request === completedRequest &&
    hydrationRequest.request === publishedSnapshot.request &&
    hydrationRequest.selection === selected &&
    hydrationRequest.key === matchKey &&
    hydrationRequest.load === onEnsureSearchMatch &&
    hydrationRequest.conversationKey === conversationKey
  if (visible && hydrationEnabled && match?.cursor && !resolvedMatch && !sameHydrationScope) {
    setHydrationRequest({
      request: publishedSnapshot.request,
      selection: selected,
      key: matchKey,
      conversationKey,
      match: match as RuntimeTranscriptSearchMatch,
      load: onEnsureSearchMatch,
    })
  } else if (hydrationRequest && (!hydrationEnabled || !sameHydrationScope)) {
    setHydrationRequest(null)
  }
  const hydrationSource = useMemo(
    () =>
      hydrationRequest
        ? createMatchHydrationResource(
            hydrationRequest.conversationKey,
            hydrationRequest.match,
            hydrationRequest.load
          )
        : undefined,
    [hydrationRequest]
  )
  const hydrationQuery = useSyncExternalStore(
    hydrationEnabled && sameHydrationScope
      ? (hydrationSource?.subscribe ?? subscribeIdleResource)
      : subscribeIdleResource,
    hydrationSource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const projectionExpired = useDeadlineExpired(
    visible &&
      hydrationEnabled &&
      sameHydrationScope &&
      !resolvedMatch &&
      hydrationQuery.status === 'ready' &&
      hydrationQuery.data
      ? hydrationQuery.data.completedAt + 1500
      : undefined
  )
  const hydrationStatus: Hydration['status'] =
    hydrationQuery.status === 'error'
      ? 'failed'
      : hydrationQuery.status === 'ready'
        ? projectionExpired
          ? 'unresolved'
          : 'done'
        : 'pending'
  const currentHydration = useMemo<Hydration | null>(
    () =>
      hydrationEnabled && sameHydrationScope && hydrationRequest
        ? {
            request: hydrationRequest.request,
            selection: hydrationRequest.selection,
            key: hydrationRequest.key,
            status: hydrationStatus,
          }
        : null,
    [hydrationEnabled, sameHydrationScope, hydrationRequest, hydrationStatus]
  )

  const matchCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const match of matches) {
      const target = resolveConversationMatch(
        match,
        messages,
        publishedSnapshot.request.query,
        searchMessages
      )
      if (target)
        counts.set(
          target.messageId,
          Math.max(counts.get(target.messageId) ?? 0, target.occurrence + 1)
        )
    }
    return counts
  }, [matches, messages, searchMessages, publishedSnapshot.request])
  const candidateTarget = useMemo(() => {
    if (
      publishedSnapshot.request !== completedRequest ||
      selected.index !== index ||
      !resolvedMatch ||
      currentHydration?.status === 'pending' ||
      currentHydration?.status === 'failed'
    )
      return null
    return { query: publishedSnapshot.request.query, ...resolvedMatch, matchCounts }
  }, [
    completedRequest,
    resolvedMatch,
    currentHydration,
    publishedSnapshot.request,
    matchCounts,
    selected,
    index,
  ])
  // Only a changed hit or an explicit selection should restart navigation.
  const targetChanged = useMemo(
    () => !sameSearchTarget(navigationTarget.target, candidateTarget),
    [navigationTarget.target, candidateTarget]
  )
  if (navigationTarget.selection !== selected || targetChanged)
    setNavigationTarget({ selection: selected, target: candidateTarget })
  const searchTarget = navigationTarget.target
  const reportNavigationFailure = useCallback(
    (target: ConversationSearchTarget) => {
      if (
        !enabled ||
        queryPending ||
        publishedSnapshot.request !== completedRequest ||
        !searchTarget ||
        target.query !== searchTarget.query ||
        target.messageId !== searchTarget.messageId ||
        target.regionId !== searchTarget.regionId ||
        target.range?.start !== searchTarget.range?.start ||
        target.range?.end !== searchTarget.range?.end ||
        target.occurrence !== searchTarget.occurrence
      )
        return
      setLocationFailure({ request: completedRequest, selection: selected, key: matchKey })
    },
    [
      enabled,
      queryPending,
      publishedSnapshot.request,
      searchTarget,
      completedRequest,
      selected,
      matchKey,
    ]
  )
  const changeQuery = useCallback(
    (value: string) => {
      const request = input.change(value)
      if (!value.trim()) {
        setPublishedSnapshot({ request, result: EMPTY_RESULT })
        setSelected({ index: 0 })
      }
    },
    [input]
  )
  const dismiss = useCallback(
    (restoreFocus: boolean) => {
      setOpen(false)
      const request = input.change('')
      setPublishedSnapshot({ request, result: EMPTY_RESULT })
      setSelected({ index: 0 })
      const element = focusOwner.element
      setFocusOwner({ conversationKey, element: null })
      if (restoreFocus && focusOwner.conversationKey === conversationKey && element?.isConnected)
        element.focus({ preventScroll: true })
    },
    [conversationKey, focusOwner, input]
  )
  const close = useCallback(() => dismiss(true), [dismiss])
  const handleBrowserFindOpened = useCallback(() => {
    if (open) dismiss(false)
  }, [dismiss, open])
  const handleConversationFindOpened = useCallback(
    (event: Event) => {
      const detail = (event as CustomEvent<{ owner?: string }>).detail
      if (open && detail?.owner && detail.owner !== ownerId) dismiss(false)
    },
    [dismiss, open, ownerId]
  )
  useDOMEvent('window', EMBEDDED_BROWSER_FIND_OPENED_EVENT, handleBrowserFindOpened, {
    enabled: open,
  })
  useDOMEvent('window', CONVERSATION_FIND_OPENED_EVENT, handleConversationFindOpened, {
    enabled: open,
  })
  const step = useCallback(
    (direction: 1 | -1) => {
      if (matches.length)
        setSelected({ index: (index + direction + matches.length) % matches.length })
    },
    [index, matches.length]
  )
  const submit = useCallback(
    (direction: 1 | -1) => {
      if (publishedSnapshot.request.query.trim() !== query.trim()) {
        input.commit()
        setSelected({ index: 0 })
        return
      }
      step(direction)
    },
    [query, input, publishedSnapshot.request, step]
  )
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return
      const platform = getPlatform()
      const primary =
        platform === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      const openShortcut =
        primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f'
      const stepShortcut =
        open &&
        ((primary && !event.altKey && event.key.toLowerCase() === 'g') ||
          (platform !== 'mac' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            event.key === 'F3'))
      const closeShortcut = open && event.key === 'Escape'
      if (!openShortcut && !stepShortcut && !closeShortcut) return
      // Browser chrome owns its shortcuts even when page find is unavailable.
      const target = event.target instanceof Element ? event.target : document.activeElement
      if (
        target?.closest(
          '.cm-editor, .xterm, [data-editor-search-surface], [data-pierre-editor-surface], dialog[open], [role="dialog"], [data-testid="workspace-browser-panel"], [data-testid="collaboration-embedded-browser-panel"], [data-testid="workspace-browser-find-bar"]'
        )
      )
        return
      const findBarTarget = target?.closest('[data-testid="conversation-find-bar"]')
      if (findBarTarget && !open) return
      const surface = findSurfaceRef?.current
      // Keyboard navigation can enter another pane without a pointer event. Only
      // a direct find request from its focused surface may activate that pane.
      if (
        !shortcutsActive &&
        (!openShortcut ||
          !surface ||
          target !== document.activeElement ||
          !surface.contains(target))
      )
        return
      if (surface && !findBarTarget) {
        const targetSurface = target?.closest<HTMLElement>('[data-conversation-find-surface]')
        const activeElement = document.activeElement
        const activeSurface =
          activeElement instanceof HTMLElement
            ? activeElement.closest<HTMLElement>('[data-conversation-find-surface]')
            : null
        const eventSurface = targetSurface ?? activeSurface
        if (eventSurface && eventSurface !== surface) return
        // A pane title belongs to its main conversation, not the docked side chat.
        if (openShortcut && requireFindFocus && !eventSurface) return
      }
      if (openShortcut) {
        event.preventDefault()
        event.stopPropagation()
        if (!open)
          setFocusOwner({
            conversationKey,
            element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
          })
        const selection = window.getSelection()?.toString().trim()
        if (selection && !/[\r\n]/.test(selection)) changeQuery(selection)
        setOpen(true)
        setFocusRequest(current => current + 1)
        const owner = surface ?? window
        owner.dispatchEvent(
          new CustomEvent(CONVERSATION_FIND_OPENED_EVENT, {
            bubbles: true,
            detail: { owner: ownerId },
          })
        )
      } else if (stepShortcut) {
        event.preventDefault()
        event.stopPropagation()
        submit(event.shiftKey ? -1 : 1)
      } else if (closeShortcut) {
        event.preventDefault()
        event.stopPropagation()
        close()
      }
    },
    [
      changeQuery,
      close,
      conversationKey,
      findSurfaceRef,
      open,
      ownerId,
      requireFindFocus,
      shortcutsActive,
      submit,
    ]
  )
  useDOMEvent(shortcutsActive ? 'window' : paneHost, 'keydown', handleKeyDown, { enabled: active })

  const searchFailed = !queryPending && remoteSearch.status === 'error'
  const failure =
    !enabled || queryPending
      ? null
      : searchFailed
        ? 'request'
        : currentHydration?.status === 'failed'
          ? 'load'
          : (currentHydration?.status === 'unresolved' && !resolvedMatch) ||
              (locationFailure?.request === completedRequest &&
                locationFailure.selection === selected &&
                locationFailure.key === matchKey)
            ? 'locate'
            : null
  const historyFailed = failure === 'load'
  const remotePending = Boolean(
    onSearchTranscript && (remoteSearch.status === 'idle' || remoteSearch.status === 'loading')
  )
  const historyLoading = Boolean(
    enabled &&
    !queryPending &&
    !failure &&
    (remotePending ||
      (publishedSnapshot.request === completedRequest && match?.cursor && !resolvedMatch) ||
      currentHydration?.status === 'pending')
  )
  const isLoading = enabled && (queryPending || historyLoading || Boolean(props.loading))
  return {
    open: visible,
    barMounted: open && active,
    liveSnapshot,
    query,
    queryPending,
    focusRequest,
    changeQuery,
    close,
    step,
    submit,
    navigationRequest: selected,
    searchTarget: visible ? searchTarget : null,
    reportNavigationFailure,
    result: { matches: totalMatches, active: matches.length ? index + 1 : 0, isCapped },
    isLoading,
    historyLoading,
    historyFailed: Boolean(historyFailed),
    failure,
    retry: () => {
      if (searchFailed) {
        if (transcriptSource?.getSnapshot().status === 'error') void transcriptSource.reload()
      } else if (currentHydration?.status === 'failed') {
        if (hydrationSource?.getSnapshot().status === 'error') void hydrationSource.reload()
      } else if (failure === 'locate') {
        // Rebuild the result and its anchor; reloading the same stale hit cannot repair it.
        input.change(query)
        setSelected({ index: 0 })
        setLocationFailure(null)
      }
    },
  }
}

export type ConversationFindController = ReturnType<typeof useConversationFind>

// Diagnostic timing never participates in the memoized search result.
function measureSearch<T>(
  name: 'search-index' | 'search-match',
  details: Record<string, number>,
  compute: () => T
): T {
  if (!isConversationDiagnosticsEnabled()) return compute()
  const startedAt = performance.now()
  const result = compute()
  recordConversationDiagnostic(name, { ...details, elapsedMs: performance.now() - startedAt })
  return result
}

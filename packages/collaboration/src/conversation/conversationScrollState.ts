import type { RefObject } from 'react'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import {
  getConversationScrollSnapshot,
  type ConversationScrollSnapshot,
} from './conversationViewportCache'
import {
  getDistanceFromBottom,
  isConversationScrollInput,
  scrollToControllerBottom,
  setDistanceFromBottom,
} from './conversationViewportScroll'
import {
  BOTTOM_THRESHOLD,
  SCROLLED_TO_BOTTOM_THRESHOLD,
  type ConversationLayoutChangeReason,
  type ScrollableMessageAreaProps,
  type UserViewportAnchor,
  type RuntimeTranscriptGap,
} from './scrollableMessageTypes'
import {
  createScrollSnapshot,
  findLatestGuidanceMessageId,
  findLatestUserMessageId,
  isConversationAnchorChunk,
  matchesAnchorText,
  restoreConversationAnchor,
  setConversationScrollSnapshot,
} from './conversationScrollGeometry'
import { createReaderViewportAnchor } from './readerViewportAnchor'
import type { ConversationVirtualizer } from './useConversationVirtualizer'
import { findMessageIndex, messageScrollState, streamingLayoutChanged } from './messageHistory'
import { runtimeTranscriptGapKey } from './RuntimeTranscriptGapMarker'
import { recordConversationScrollDiagnostic } from './conversationDiagnostics'
import { notifyConversationScrollIntentReset } from './conversationScrollWrite'
import { getSelfLayoutResizingHost, onLayoutResizingSettled } from '../layoutResizing'
import {
  requestSafeAnimationFrame,
  cancelSafeAnimationFrame,
  type SafeAnimationFrameHandle,
} from '../markdown/safeAnimationFrame'

export interface ConversationScrollInput {
  messages: WorkbenchMessage[]
  scrollRef: RefObject<HTMLDivElement | null>
  externalScrollInteractionRef?: RefObject<HTMLElement | null>
  loading?: boolean
  isWaitingForAssistant?: boolean
  autoScrollSuspended?: boolean
  initialScrollPosition?: 'restore' | 'latest'
  messageTarget?: ScrollableMessageAreaProps['messageTarget']
  onLoadTranscriptGap?: (gap: RuntimeTranscriptGap) => Promise<void> | void
}
type ScrollConfiguration = Omit<
  ConversationScrollInput,
  'scrollRef' | 'externalScrollInteractionRef'
>
interface ScrollPorts {
  scrollRef: ConversationScrollInput['scrollRef']
  externalScrollInteractionRef: ConversationScrollInput['externalScrollInteractionRef']
  owner: { lease: symbol | null }
  contentRef: RefObject<HTMLDivElement | null>
  virtualizerRef: RefObject<ConversationVirtualizer | null>
}
type ViewportMode = 'follow' | 'read' | 'navigate' | 'drag'
const JUMP_DURATION_MS = 260
const JUMP_SNAP_PX = 24

interface ScrollSnapshot {
  mode: ViewportMode
  virtualAnchorToEnd: boolean
  showScrollButton: boolean
  turnNavigationLoading: boolean
  turnNavigationTargetMessageId: string | null
  loadingTranscriptGapKey: string | null
  viewport: HTMLDivElement | null
  interaction: HTMLElement | null
}

/** One actual transcript viewport owns follow intent, navigation, reader anchors and paging. */
export function createConversationScrollState(
  currentScrollKey: string | null,
  initialInput: ScrollConfiguration
) {
  let contentRef: ScrollPorts['contentRef'] = { current: null }
  let virtualizerRef: ScrollPorts['virtualizerRef'] = { current: null }
  let ownedVirtualizer: ConversationVirtualizer | null = null
  const readVirtualizer = () => {
    if (owned()) ownedVirtualizer = virtualizerRef.current
    return ownedVirtualizer
  }
  let messages: WorkbenchMessage[] = []
  let scrollRef: RefObject<HTMLDivElement | null> = { current: null }
  let externalScrollInteractionRef: RefObject<HTMLElement | null> | undefined
  let loading: boolean | undefined
  let autoScrollSuspended: boolean | undefined
  let initialScrollPosition: 'restore' | 'latest' | undefined
  let onLoadTranscriptGap: ConversationScrollInput['onLoadTranscriptGap']
  let streaming = false
  let input: ConversationScrollInput | null = null
  let contentLease: symbol | null = null
  let contentOwner: ScrollPorts['owner'] | null = null
  let hasContentPort = false
  let stopped = false
  const listeners = new Set<() => void>()
  const owned = () =>
    !stopped &&
    (hasContentPort
      ? contentLease !== null && contentOwner?.lease === contentLease
      : listeners.size > 0)
  let state: ScrollSnapshot = {
    mode: 'follow',
    virtualAnchorToEnd:
      !initialInput.autoScrollSuspended &&
      messageScrollState(initialInput.messages).streaming.length === 0,
    showScrollButton: false,
    turnNavigationLoading: false,
    turnNavigationTargetMessageId: null,
    loadingTranscriptGapKey: null,
    viewport: null,
    interaction: null,
  }
  function publish(change?: Partial<ScrollSnapshot>) {
    // Only one writer can own the viewport while a follow animation is active.
    const virtualAnchorToEnd =
      (change?.mode ?? state.mode) === 'follow' &&
      !streaming &&
      !autoScrollSuspended &&
      followMotion === null
    if (
      virtualAnchorToEnd === state.virtualAnchorToEnd &&
      (!change ||
        (Object.keys(change) as (keyof ScrollSnapshot)[]).every(key => change[key] === state[key]))
    )
      return
    state = { ...state, ...change, virtualAnchorToEnd }
    for (const listener of listeners) listener()
  }
  const readerState = {
    anchor: null as UserViewportAnchor | null,
    selfScrollOffset: 0,
    lastMeasuredLayout: null as string | null,
    lastScrollPosition: null as number | null,
  }
  const reader = createReaderViewportAnchor(
    () => scrollRef.current,
    () => contentRef.current,
    readerState
  )
  const { captureUserViewportAnchor, restoreReaderPositionFromLayout } = reader
  let historyLayoutSamples = 0
  const traceHistoryLayout = (phase: 'prepare' | 'captured' | 'layout') => {
    if (!historyLayoutSamples) return
    historyLayoutSamples--
    const viewport = scrollRef.current
    const anchor = readerState.anchor
    const item = anchor?.element.closest<HTMLElement>(
      '[data-runtime-item-id], [data-processing-block-id]'
    )
    // Use the host's persisted diagnostic channel; generic renderer logs are not retained.
    console.debug(
      '[Wework] Runtime task create diagnostic',
      JSON.stringify({
        stage: 'history-prepend-layout',
        timestamp: new Date().toISOString(),
        phase,
        mode: state.mode,
        owned: owned(),
        anchorItemId: anchor?.itemId ?? null,
        anchorConnected: anchor?.element.isConnected ?? false,
        anchorOffset: anchor?.offsetFromScrollerTop ?? null,
        anchorTextOffset: anchor?.textOffset ?? null,
        anchorScrollTop: anchor?.scrollTopPx ?? null,
        selfScrollOffset: readerState.selfScrollOffset,
        lastScrollPosition: readerState.lastScrollPosition,
        itemTop:
          item && viewport
            ? item.getBoundingClientRect().top - viewport.getBoundingClientRect().top
            : null,
        scrollTop: viewport?.scrollTop ?? null,
        scrollHeight: viewport?.scrollHeight ?? null,
        clientHeight: viewport?.clientHeight ?? null,
      })
    )
  }
  let lastSnapshot: { key: string | null; snapshot: ConversationScrollSnapshot } | null = null
  let restoring: ConversationScrollSnapshot | null = null
  let restoreNeedsDistance = false
  let inputActive = false
  let inputDirection: 'backward' | 'forward' | null = null
  let followMotion:
    | { viewport: HTMLDivElement; end: number }
    | { viewport: HTMLDivElement; frame: SafeAnimationFrameHandle }
    | null = null
  let layoutFrame: SafeAnimationFrameHandle | null = null
  let followBehavior: 'auto' | 'smooth' = 'auto'
  let initializedKey: string | null | undefined
  let command = false
  const clearAnchor = () => {
    readerState.anchor = null
    readerState.selfScrollOffset = 0
    readerState.lastMeasuredLayout = null
  }
  const cancelFollowMotion = () => {
    const active = followMotion
    followMotion = null
    if (!active) return
    if ('frame' in active) return cancelSafeAnimationFrame(active.frame)
    if (!owned()) return
    const { viewport } = active
    viewport.scrollTo({ top: viewport.scrollTop, behavior: 'instant' })
  }
  const cancelMotion = () => {
    if (layoutFrame) cancelSafeAnimationFrame(layoutFrame)
    layoutFrame = null
    cancelFollowMotion()
    publish()
    readVirtualizer()?.cancelScroll()
  }
  const changeMode = (next: ViewportMode) => {
    if (next === 'read' && state.mode === 'read') return
    publish({ mode: next })
    // Disable both append follow and resize-at-end before the next React commit.
    const engine = readVirtualizer()
    if (engine && next !== 'follow') {
      engine.cancelScroll()
      engine.shouldAdjustScrollPositionOnItemSizeChange = next === 'read' ? undefined : () => false
      engine.setOptions({
        ...engine.options,
        anchorTo: next === 'navigate' || next === 'drag' ? 'start' : 'end',
        followOnAppend: false,
        scrollEndThreshold: -1,
      })
    }
  }
  const onVirtualScrollAdjustment = (delta: number) => {
    if (!owned()) return
    if (!command && readerState.anchor) readerState.selfScrollOffset += delta
  }
  const writeOffset = (top: number, behavior: ScrollBehavior = 'auto') => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport) return
    const currentOffset = viewport.scrollTop
    if (top === currentOffset) {
      readerState.lastScrollPosition = currentOffset
      return
    }
    command = true
    try {
      scrollToControllerBottom(viewport, top, behavior)
    } finally {
      command = false
    }
    readerState.lastScrollPosition = viewport.scrollTop
  }
  const publishScrollButton = (distanceFromBottom: number) => {
    const showScrollButton = distanceFromBottom > BOTTOM_THRESHOLD
    if (state.showScrollButton !== showScrollButton) publish({ showScrollButton })
  }
  const pinned: ConversationScrollSnapshot = { pinnedToBottom: true, distanceFromBottomPx: 0 }
  const save = (measuredDistanceFromBottomPx?: number, sampledAnchor?: UserViewportAnchor) => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport || messages.length === 0 || autoScrollSuspended) return
    if (state.mode === 'read' && restoring?.anchor) {
      // Programmatic scrollend during restoration must retain the saved reader
      // while the virtual row and text anchor materialize. User input clears restoring.
      publishScrollButton(measuredDistanceFromBottomPx ?? getDistanceFromBottom(viewport))
      return
    }
    const snapshot: ConversationScrollSnapshot =
      state.mode === 'follow'
        ? pinned
        : state.mode === 'drag'
          ? {
              pinnedToBottom: false,
              distanceFromBottomPx: getDistanceFromBottom(viewport),
            }
          : createScrollSnapshot(viewport, sampledAnchor)
    if (state.mode === 'read' || state.mode === 'drag') snapshot.pinnedToBottom = false
    if (lastSnapshot?.key !== currentScrollKey || lastSnapshot.snapshot !== snapshot)
      lastSnapshot = { key: currentScrollKey, snapshot }
    if (currentScrollKey) setConversationScrollSnapshot(currentScrollKey, snapshot)
    publishScrollButton(measuredDistanceFromBottomPx ?? getDistanceFromBottom(viewport))
  }
  const animateJump = (viewport: HTMLDivElement) => {
    const deadline = performance.now() + JUMP_DURATION_MS
    let previousTimeLeft = JUMP_DURATION_MS
    const step = (now: number) => {
      if (!owned() || scrollRef.current !== viewport || !followMotion || !('frame' in followMotion))
        return
      // Apply the remaining fraction of cubic ease-out to the live distance.
      // Growth is spread over the remaining frames without extending the jump.
      const timeLeft = Math.max(0, Math.min(previousTimeLeft, deadline - now))
      const end = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      const remaining = (end - viewport.scrollTop) * (timeLeft / previousTimeLeft) ** 3
      if (remaining <= JUMP_SNAP_PX) {
        followMotion = null
        writeOffset(end, 'instant')
        publish()
        return
      }
      previousTimeLeft = timeLeft
      followMotion.frame = requestSafeAnimationFrame(step)
      writeOffset(end - remaining, 'instant')
    }
    followMotion = { viewport, frame: requestSafeAnimationFrame(step) }
  }
  const followEnd = (
    viewport: HTMLDivElement,
    engine: ConversationVirtualizer | null,
    animate: boolean
  ) => {
    const nativeHeight = viewport.scrollHeight
    const layoutResizing = viewport.dataset.layoutResizing === 'true'
    // A visible tail owns instant restoration, even when the task is still running.
    // Markdown can grow in this commit before the virtualizer publishes row sizes.
    // While a sidebar width transition defers virtualizer measurements, follow the
    // live native bottom instead of clamping to a stale pre-resize totalSize.
    const useNativeBottom =
      layoutResizing || (!animate && engine && engine.range?.endIndex === engine.options.count - 1)
    const height =
      engine && !useNativeBottom
        ? Math.min(nativeHeight, Math.round(engine.getTotalSize() + engine.options.scrollMargin))
        : nativeHeight
    return Math.max(0, height - viewport.clientHeight)
  }
  // MediaQueryList.matches stays live when the user changes the system preference.
  let reducedMotion: MediaQueryList | undefined
  const follow = (behavior: 'auto' | 'instant' | 'jump' = 'auto') => {
    if (!owned()) return
    if (
      state.mode !== 'follow' ||
      autoScrollSuspended ||
      state.turnNavigationLoading ||
      state.turnNavigationTargetMessageId
    )
      return
    const viewport = scrollRef.current
    if (!viewport) return
    const instant = behavior === 'instant' || viewport.dataset.layoutResizing === 'true'
    if (!instant && followMotion && 'frame' in followMotion) return
    const jump = behavior === 'jump'
    const animate = !instant && (jump || followMotion !== null || followBehavior === 'smooth')
    const engine = readVirtualizer()
    // Explicit jumps target the real scroll range, even with stale height estimates.
    const end = followEnd(viewport, jump ? null : engine, animate)
    const distanceFromBottom = Math.max(0, end - viewport.scrollTop)
    const skipVirtualRows =
      jump &&
      distanceFromBottom > 2 * viewport.clientHeight &&
      engine?.range &&
      engine.range.endIndex + engine.options.overscan < engine.options.count - 1
    if (
      distanceFromBottom < 1 ||
      !animate ||
      skipVirtualRows ||
      (jump && distanceFromBottom <= JUMP_SNAP_PX) ||
      (reducedMotion ??= window.matchMedia?.('(prefers-reduced-motion: reduce)'))?.matches ||
      typeof viewport.scrollTo !== 'function'
    ) {
      if (!jump) cancelMotion()
      if (distanceFromBottom < 1) return save(distanceFromBottom)
      writeOffset(end, instant || jump ? 'instant' : 'auto')
      save(Math.max(0, end - (readerState.lastScrollPosition ?? viewport.scrollTop)))
      return
    }
    if (followMotion?.viewport === viewport && 'end' in followMotion && followMotion.end === end)
      return
    if (engine) {
      engine.cancelScroll()
      engine.setOptions({
        ...engine.options,
        followOnAppend: false,
        scrollEndThreshold: -1,
      })
    }
    if (jump) {
      animateJump(viewport)
      save(0)
    } else {
      followMotion = { viewport, end }
      scrollToControllerBottom(viewport, end, 'smooth')
    }
    publish({ showScrollButton: false })
  }
  const handleContentLayoutChange = (reason?: 'resize') => {
    if (!owned()) return
    if (initializedKey !== currentScrollKey) return
    if (autoScrollSuspended || state.mode === 'navigate' || state.mode === 'drag') return
    const viewport = scrollRef.current
    if (!viewport) return
    const snapshot = restoring
    if (snapshot && !snapshot.pinnedToBottom) {
      if (restoreNeedsDistance || !snapshot.anchor) {
        setDistanceFromBottom(viewport, snapshot.distanceFromBottomPx, 'auto')
        restoreNeedsDistance = false
      }
      restoreConversationAnchor(viewport, snapshot)
    } else if (state.mode === 'read') {
      const before = readerState.anchor
      const sample = restoreReaderPositionFromLayout()
      if (sample && sample !== before) save(undefined, sample)
    } else if (reason === 'resize') {
      // A width change can reflow old rows as well as streamed text. Keep the
      // bottom pinned in this layout commit and let only new text restart motion.
      followBehavior = 'auto'
      follow('instant')
    } else follow()
    if (state.mode === 'read') publishScrollButton(getDistanceFromBottom(viewport))
    traceHistoryLayout('layout')
  }
  const queueContentLayoutChange = () => {
    if (layoutFrame || (followMotion && 'frame' in followMotion)) return
    layoutFrame = requestSafeAnimationFrame(() => {
      layoutFrame = null
      handleContentLayoutChange()
    })
  }
  const handleVirtualLayoutChange = (reason?: ConversationLayoutChangeReason) => {
    if (!owned()) return
    if (autoScrollSuspended) return
    if (typeof reason === 'object') {
      // A same-height materialization only affects a reader anchored in this chunk.
      const anchor = restoring?.anchor ?? readerState.anchor
      if (
        state.mode === 'read' &&
        anchor &&
        isConversationAnchorChunk(reason.materializedChunk, anchor)
      )
        handleContentLayoutChange()
      return
    }
    if (
      reason === 'resize' ||
      state.mode !== 'follow' ||
      !streaming ||
      followBehavior !== 'smooth'
    ) {
      handleContentLayoutChange(reason)
      return
    }
    queueContentLayoutChange()
  }
  let layoutObserver: ResizeObserver | null = null
  let cancelLayoutResizeSettle: (() => void) | null = null
  let observedViewport: HTMLDivElement | null = null
  let observedContent: HTMLDivElement | null = null
  // For native flow, a streamed append changes the bottom only when it resizes
  // the observed content. Markdown commits can precede layout or leave it unchanged.
  const observesStreamingBottom = () =>
    streaming && state.mode === 'follow' && layoutObserver !== null && readVirtualizer() === null

  function stopObservingLayout() {
    cancelLayoutResizeSettle?.()
    cancelLayoutResizeSettle = null
    layoutObserver?.disconnect()
    layoutObserver = null
    observedViewport = null
    observedContent = null
  }
  function scheduleLayoutResizeSettle(host: HTMLElement) {
    if (cancelLayoutResizeSettle) return
    cancelLayoutResizeSettle = onLayoutResizingSettled(host, () => {
      cancelLayoutResizeSettle = null
      handleVirtualLayoutChange('resize')
    })
  }
  function observeLayout() {
    const viewport = scrollRef.current
    const content = contentRef.current
    if (viewport === observedViewport && content === observedContent) return
    stopObservingLayout()
    if (!viewport || !content || typeof ResizeObserver === 'undefined') return
    // Scroll handling only needs size changes. Reading and publishing both
    // bounds on every scroll step also rerenders the entire transcript.
    let viewportWidth = viewport.clientWidth
    let contentWidth = content.clientWidth
    const observer = new ResizeObserver(() => {
      if (layoutObserver !== observer) return
      const resizingHost = getSelfLayoutResizingHost(viewport)
      if (resizingHost) {
        scheduleLayoutResizeSettle(resizingHost)
        if (state.mode === 'follow') queueContentLayoutChange()
        return
      }
      const nextViewportWidth = viewport.clientWidth
      const nextContentWidth = content.clientWidth
      const resized = nextViewportWidth !== viewportWidth || nextContentWidth !== contentWidth
      viewportWidth = nextViewportWidth
      contentWidth = nextContentWidth
      // Native layout is current in ResizeObserver. Start the smooth follow here,
      // but keep coalescing retargets and virtual measurements in their own frame.
      if (!resized && !inputActive && !layoutFrame && !followMotion && observesStreamingBottom()) {
        handleContentLayoutChange()
      } else {
        handleVirtualLayoutChange(resized ? 'resize' : undefined)
      }
    })
    layoutObserver = observer
    observer.observe(viewport)
    observer.observe(content)
    observedViewport = viewport
    observedContent = content
  }
  const preserveScrollPositionForNextLayout = () => {
    if (!owned()) return
    cancelMotion()
    if (state.mode === 'drag') return
    restoring = null
    changeMode('read')
    captureUserViewportAnchor()
  }
  const preserveUserMessagePosition = preserveScrollPositionForNextLayout
  const prepareForHistoryPrepend = () => {
    historyLayoutSamples = 8
    traceHistoryLayout('prepare')
    if (!owned()) return
    // Prefetching a short initial page must retain live following. A reader already
    // browsing history owns a semantic anchor, including growth inside one turn.
    if (state.mode === 'read') preserveScrollPositionForNextLayout()
    traceHistoryLayout('captured')
  }
  const finishNavigation = (keepReading = false) => {
    if (!owned()) return
    if (state.turnNavigationLoading || state.turnNavigationTargetMessageId) return
    if (state.mode !== 'navigate') return
    const viewport = scrollRef.current
    if (!viewport) return
    restoring = null
    // An explicit reading target can fit before the rest of the transcript arrives.
    const nextMode =
      !keepReading && getDistanceFromBottom(viewport) <= SCROLLED_TO_BOTTOM_THRESHOLD
        ? 'follow'
        : 'read'
    changeMode(nextMode)
    clearAnchor()
    if (nextMode === 'read') captureUserViewportAnchor()
    save()
  }
  const handleTurnNavigationScrollTargetChange = (messageId: string | null) => {
    if (!owned()) return
    const previousTarget = state.turnNavigationTargetMessageId
    publish({ turnNavigationTargetMessageId: messageId })
    if (messageId) {
      cancelMotion()
      changeMode('navigate')
      clearAnchor()
      restoring = null
    } else if (previousTarget !== null) {
      const target = input?.messageTarget
      finishNavigation(target !== 'latest' && previousTarget === target?.messageId)
    }
  }
  const handleTurnNavigationLoadStateChange = (loading: boolean) => {
    if (!owned()) return
    const wasLoading = state.turnNavigationLoading
    publish({ turnNavigationLoading: loading })
    if (loading) {
      cancelMotion()
      changeMode('navigate')
    } else if (wasLoading) finishNavigation()
  }

  let previousCommit: {
    key: string | null
    count: number
    user: string | null
    guidance: string | null
    loading: boolean
    messages: WorkbenchMessage[]
    suspended: boolean
  } | null = null

  function commit(next: ConversationScrollInput, refresh = false) {
    const previousInput = input
    const previousViewport = state.viewport
    const previousInteraction = state.interaction
    input = next
    ;({
      messages,
      scrollRef,
      externalScrollInteractionRef,
      loading,
      autoScrollSuspended,
      initialScrollPosition,
      onLoadTranscriptGap,
    } = next)
    streaming = messageScrollState(messages).streaming.length > 0
    publish({
      viewport: scrollRef.current,
      interaction: externalScrollInteractionRef?.current ?? null,
    })
    if (!owned()) return
    observeLayout()
    if (previousViewport !== state.viewport) cancelMotion()
    const changed =
      !previousInput ||
      previousInput.messages !== next.messages ||
      previousInput.loading !== next.loading ||
      previousInput.isWaitingForAssistant !== next.isWaitingForAssistant ||
      previousInput.autoScrollSuspended !== next.autoScrollSuspended ||
      previousInput.initialScrollPosition !== next.initialScrollPosition
    const followRequested =
      next.messageTarget === 'latest' &&
      previousInput?.messageTarget !== 'latest' &&
      state.mode !== 'follow'
    if (changed || followRequested) reconcile(followRequested)
    else if (
      refresh ||
      previousViewport !== state.viewport ||
      previousInteraction !== state.interaction
    )
      handleContentLayoutChange()
  }
  function reconcile(followRequested: boolean) {
    const previous = previousCommit
    const user = findLatestUserMessageId(messages)
    const guidance = findLatestGuidanceMessageId(messages)
    const changed = !previous || previous.key !== currentScrollKey
    const loaded = previous?.count === 0 && messages.length > 0
    const resumed = previous?.suspended && !autoScrollSuspended
    const guidanceChanged = guidance !== null && guidance !== previous?.guidance
    const firstUserAfterHistory = user !== null && previous?.user === null
    const previousTail =
      guidanceChanged || firstUserAfterHistory ? previous?.messages.at(-1) : undefined
    const previousTailIndex = previousTail ? findMessageIndex(messages, previousTail.id) : -1
    const guidanceIndex = guidanceChanged ? findMessageIndex(messages, guidance) : -1
    const latestGuidance = messages[guidanceIndex]
    // Guidance can split and replace the tail message. In that case its creation
    // time distinguishes a new instruction from an older hydrated instruction.
    const newGuidance =
      guidanceChanged &&
      (previousTailIndex >= 0
        ? guidanceIndex > previousTailIndex
        : previousTail &&
          latestGuidance &&
          Date.parse(latestGuidance.createdAt) > Date.parse(previousTail.createdAt))
    const sent =
      !changed &&
      // A synced reply may arrive after opening a message. Local submission releases the target.
      (!input?.messageTarget || input.messageTarget === 'latest') &&
      !loading &&
      !previous.loading &&
      // A paged Goal history can contain only assistant replies. Distinguish a
      // new request after its tail from an older user prompt prepended by paging.
      ((user !== null &&
        user !== previous.user &&
        (previous.user !== null ||
          (previousTailIndex >= 0 && findMessageIndex(messages, user) > previousTailIndex))) ||
        (previous.count === 0 && messages.at(-1)?.role === 'user') ||
        newGuidance)
    // Opening/hydrating history establishes a position; only new content in an
    // already-loaded conversation requests streaming motion. Keep that intent
    // through the ResizeObserver measurements caused by the same content commit.
    if (
      changed ||
      loaded ||
      sent ||
      followRequested ||
      resumed ||
      loading ||
      previous?.loading ||
      autoScrollSuspended
    ) {
      cancelMotion()
      followBehavior = sent && streaming ? 'smooth' : 'auto'
    } else if (!streaming) followBehavior = 'auto'
    else if (messages !== previous.messages && streamingLayoutChanged(previous.messages, messages))
      followBehavior = 'smooth'
    previousCommit = {
      key: currentScrollKey,
      count: messages.length,
      user,
      guidance,
      loading: Boolean(loading),
      messages,
      suspended: Boolean(autoScrollSuspended),
    }
    if (changed) {
      clearAnchor()
      restoring = null
      inputActive = false
      publish({ turnNavigationTargetMessageId: null, turnNavigationLoading: false })
    }
    initializedKey = currentScrollKey
    if (
      (changed || loaded) &&
      messages.length > 0 &&
      !(loaded && !changed && (state.mode === 'read' || state.mode === 'navigate'))
    ) {
      const snapshot =
        initialScrollPosition === 'latest'
          ? undefined
          : currentScrollKey
            ? getConversationScrollSnapshot(currentScrollKey)
            : undefined
      restoring = snapshot && !snapshot.pinnedToBottom ? snapshot : null
      restoreNeedsDistance = restoring !== null
      changeMode(snapshot && !snapshot.pinnedToBottom ? 'read' : 'follow')
      const viewport = scrollRef.current
      if (viewport && snapshot && !snapshot.pinnedToBottom && !autoScrollSuspended) {
        setDistanceFromBottom(viewport, snapshot.distanceFromBottomPx, 'auto')
        restoreConversationAnchor(viewport, snapshot)
      }
    }
    if (sent || followRequested) {
      clearAnchor()
      restoring = null
      changeMode('follow')
    }
    if (changed || loaded || sent || resumed || followRequested) handleContentLayoutChange()
    // Stream commits can precede row measurement. Batch their bottom reads while
    // allowing the virtualizer to restore a newly materialized tail immediately.
    else if (streaming && state.mode === 'follow') {
      if (!observesStreamingBottom()) queueContentLayoutChange()
    } else handleVirtualLayoutChange()
  }
  let pointerStepObserved = true
  const markInput = (event: Event) => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport) return
    if (!isConversationScrollInput(event)) return
    const interaction = externalScrollInteractionRef?.current
    const scrollbarPointer =
      interaction?.contains(event.target as Node) && event instanceof PointerEvent
    if (event instanceof PointerEvent && !scrollbarPointer) return
    const sample = state.mode === 'read' ? restoreReaderPositionFromLayout() : undefined
    cancelMotion()
    notifyConversationScrollIntentReset(viewport)
    restoring = null
    inputActive = true
    inputDirection =
      event instanceof WheelEvent && event.deltaY !== 0
        ? event.deltaY < 0
          ? 'backward'
          : 'forward'
        : event instanceof KeyboardEvent
          ? ['ArrowUp', 'PageUp', 'Home'].includes(event.key)
            ? 'backward'
            : 'forward'
          : null
    pointerStepObserved = false
    recordConversationScrollDiagnostic('scroll-input', viewport, {
      deltaY: event instanceof WheelEvent ? event.deltaY : null,
      paused: state.mode === 'read',
    })
    readerState.lastScrollPosition = viewport.scrollTop
    if (event instanceof KeyboardEvent && event.key === 'End') {
      // End selects follow intent before row measurements can change the range.
      inputActive = false
      clearAnchor()
      changeMode('follow')
      return
    }
    if (scrollbarPointer) {
      changeMode('drag')
      clearAnchor()
    } else {
      if (!sample) captureUserViewportAnchor()
      // Publish reader intent before row measurements can precede native scroll delivery.
      if (
        inputDirection === 'backward' ||
        getDistanceFromBottom(viewport) > SCROLLED_TO_BOTTOM_THRESHOLD
      )
        changeMode('read')
    }
  }
  const scroll = () => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport) return
    if (autoScrollSuspended || state.mode === 'navigate') return
    if (state.mode === 'drag') {
      readerState.lastScrollPosition = viewport.scrollTop
      pointerStepObserved = true
      save()
      return
    }
    if (inputActive) {
      const previous = readerState.lastScrollPosition ?? viewport.scrollTop
      const upward =
        inputDirection === 'backward' ||
        (inputDirection === null && viewport.scrollTop < previous - 0.5)
      changeMode(
        !upward && getDistanceFromBottom(viewport) <= SCROLLED_TO_BOTTOM_THRESHOLD
          ? 'follow'
          : 'read'
      )
      readerState.lastScrollPosition = viewport.scrollTop
      const sample = restoreReaderPositionFromLayout()
      save(undefined, sample)
      pointerStepObserved = true
    } else {
      const resizingHost = getSelfLayoutResizingHost(viewport)
      if (resizingHost) {
        scheduleLayoutResizeSettle(resizingHost)
        if (state.mode === 'follow' && followMotion === null) queueContentLayoutChange()
        return
      }
      if (state.mode === 'read') handleContentLayoutChange()
      // User input samples its own starting offset. Reading during native motion can flush styles.
      else if (followMotion === null) {
        // A queued stream layout already owns the next bottom measurement.
        if (!streaming || layoutFrame === null) follow()
      }
    }
  }
  const endInput = () => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport) return
    if (state.mode === 'drag') return
    if (!inputActive && getSelfLayoutResizingHost(viewport)) {
      scheduleLayoutResizeSettle(viewport)
      return
    }
    if (!inputActive && state.mode === 'follow' && followMotion?.viewport === viewport) {
      if ('frame' in followMotion || Math.abs(followMotion.end - viewport.scrollTop) > 1) return
      followMotion = null
      publish()
    }
    inputActive = false
    // Chromium may emit scrollend for every wheel tick. The scroll handler
    // has already sampled this position when no movement followed it.
    const anchor = readerState.anchor
    const settled =
      state.mode === 'read' &&
      anchor?.element.isConnected &&
      anchor.scrollTopPx + readerState.selfScrollOffset === viewport.scrollTop &&
      matchesAnchorText(anchor.element, anchor.text)
    save(undefined, settled ? anchor : undefined)
  }
  const endDrag = () => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport) return
    if (state.mode !== 'drag') return
    inputActive = false
    const nextMode =
      getDistanceFromBottom(viewport) <= SCROLLED_TO_BOTTOM_THRESHOLD ? 'follow' : 'read'
    changeMode(nextMode)
    clearAnchor()
    if (nextMode === 'read') captureUserViewportAnchor()
    save()
  }
  const drag = (event: PointerEvent) => {
    if (!owned()) return
    const viewport = scrollRef.current
    if (!viewport) return
    if (event.buttons === 1 && pointerStepObserved) markInput(event)
  }

  const handleScrollToBottom = () => {
    if (!owned()) return
    cancelMotion()
    notifyConversationScrollIntentReset(scrollRef.current)
    clearAnchor()
    restoring = null
    inputActive = false
    followBehavior = 'auto'
    changeMode('follow')
    follow('jump')
  }

  let gapLoadOwner: object | null = null
  const autoLoadedTranscriptGapKeys = new Set<string>()
  const loadTranscriptGap = async (gap: RuntimeTranscriptGap, reason: 'visible' | 'click') => {
    if (!owned() || !onLoadTranscriptGap || state.loadingTranscriptGapKey) return
    const gapKey = runtimeTranscriptGapKey(gap)
    if (reason === 'visible') {
      if (autoLoadedTranscriptGapKeys.has(gapKey)) return
      autoLoadedTranscriptGapKeys.add(gapKey)
    }
    // Automatic gap hydration preserves the current viewport intent, just like history prefetch.
    if (reason === 'click' || state.mode === 'read') preserveScrollPositionForNextLayout()
    const owner = {}
    gapLoadOwner = owner
    publish({ loadingTranscriptGapKey: gapKey })
    try {
      await onLoadTranscriptGap(gap)
    } catch (error) {
      console.error('[Wework] Message area transcript gap load failed', {
        gap,
        gapKey,
        reason,
        error,
      })
    } finally {
      if (owned() && gapLoadOwner === owner) {
        gapLoadOwner = null
        publish({
          loadingTranscriptGapKey:
            state.loadingTranscriptGapKey === gapKey ? null : state.loadingTranscriptGapKey,
        })
      }
    }
  }

  function persist() {
    if (currentScrollKey && lastSnapshot?.key === currentScrollKey)
      setConversationScrollSnapshot(currentScrollKey, lastSnapshot.snapshot)
  }
  function stop() {
    stopObservingLayout()
    cancelMotion()
    reader.dispose()
    persist()
    gapLoadOwner = null
    autoLoadedTranscriptGapKeys.clear()
    publish({ loadingTranscriptGapKey: null })
  }
  return {
    getSnapshot: () => state,
    update(next: ConversationScrollInput, ports: ScrollPorts) {
      ;({ contentRef, virtualizerRef } = ports)
      commit(next)
    },
    subscribe(listener: () => void) {
      stopped = false
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size > 0 || contentLease !== null) return
          stopped = true
          stop()
        })
      }
    },
    bindContent(node: HTMLDivElement, ports: ScrollPorts) {
      ;({ contentRef, virtualizerRef } = ports)
      contentRef.current = node
      const lease = Symbol('conversation-scroll-content')
      const resumed = stopped
      stopped = false
      hasContentPort = true
      contentLease = lease
      contentOwner = ports.owner
      contentOwner.lease = lease
      commit(
        {
          ...(input ?? initialInput),
          scrollRef: ports.scrollRef,
          externalScrollInteractionRef: ports.externalScrollInteractionRef,
        },
        resumed
      )
      return () => {
        if (contentLease !== lease) return
        // Cancel motion while this content still owns the viewport.
        cancelFollowMotion()
        contentLease = null
        stopObservingLayout()
        if (ports.owner.lease === lease) {
          ports.owner.lease = null
          if (contentRef.current === node) contentRef.current = null
        }
        persist()
        queueMicrotask(() => {
          if (contentLease !== null) return
          stopped = true
          stop()
        })
      }
    },
    captureNativeScrollRange() {
      if (!owned() || command || inputActive || state.mode !== 'read') return
      reader.captureNativeScrollRange()
    },
    hasReaderAnchor: () =>
      owned() &&
      state.mode === 'read' &&
      !autoScrollSuspended &&
      !restoring &&
      readerState.anchor?.element.isConnected === true,
    markInput,
    scroll,
    endInput,
    endDrag,
    drag,
    handleTurnNavigationScrollTargetChange,
    handleTurnNavigationLoadStateChange,
    handleContentLayoutChange,
    handleVirtualLayoutChange(reason?: ConversationLayoutChangeReason) {
      if (reason === undefined && observesStreamingBottom()) return
      handleVirtualLayoutChange(reason)
    },
    handleScrollToBottom,
    preserveScrollPositionForNextLayout,
    prepareForHistoryPrepend,
    preserveUserMessagePosition,
    onVirtualScrollAdjustment,
    loadTranscriptGap,
  }
}

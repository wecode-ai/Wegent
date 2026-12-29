import { useDOMEvent, useIntersectionEvent } from '../dom-events'
import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button as ControlButton } from '../markdown/Button'

import { useConversationTranslation } from './ConversationTranslation'
import { isConversationScrollInput } from './conversationViewportScroll'

interface ConversationHistoryBoundaryProps {
  boundaryKey: string
  hasMore: boolean
  externalViewport: boolean
  loading: boolean
  failed?: boolean
  suspended: boolean
  manual?: boolean
  controlsTarget: HTMLElement | null
  viewport: HTMLDivElement | null
  onPrepare: (automatic: boolean) => void
  onLoad?: () => Promise<void> | void
}

function historyPrefetchMargin(root: Element | Document | null): string {
  // Fetch one viewport ahead, even in short reading panes.
  return Math.max(root instanceof Element ? root.clientHeight : 0, 800) + 'px 0px 0px'
}

// Allow the first cold read and its initial layout to finish before reaching
// the top. Subsequent reads use the cost observed in this conversation.
const INITIAL_READ_MS = 450
const LAYOUT_LEAD_MS = 80
const WHEEL_SAMPLE_MS = 50
const WHEEL_GAP_MS = 150
const MAX_PREFETCH_VIEWPORTS = 6

export function ConversationHistoryBoundary({
  boundaryKey,
  hasMore,
  externalViewport,
  loading,
  failed = false,
  suspended,
  manual = false,
  controlsTarget,
  viewport,
  onPrepare,
  onLoad,
}: ConversationHistoryBoundaryProps) {
  const { t } = useConversationTranslation()
  const markerRef = useRef<HTMLDivElement>(null)
  const attemptRef = useRef<{ key: string; pending: boolean } | null>(null)
  const readMs = useRef(INITIAL_READ_MS)
  const previousWheel = useRef<{ top: number; time: number } | null>(null)
  const [visibleBoundary, setVisibleBoundary] = useState<string | null>(null)
  const [request, setRequest] = useState<{
    boundaryKey: string
    automatic: boolean
    status: 'loading' | 'completed' | 'failed'
  } | null>(null)
  const currentRequest = request?.boundaryKey === boundaryKey ? request : null
  const status = currentRequest?.status ?? 'idle'
  const requestPending = request?.status === 'loading'

  // A full reload can return the same cursor. The marker owns each attempt,
  // while the progress host survives its removal to finish fading out.
  const bindMarker = useCallback((marker: HTMLDivElement | null) => {
    markerRef.current = marker
    attemptRef.current = null
    previousWheel.current = null
    if (marker) {
      setRequest(null)
      setVisibleBoundary(null)
    }
  }, [])

  const load = useCallback(
    async (automatic: boolean) => {
      const previous = attemptRef.current
      if (!markerRef.current || !onLoad || loading || previous?.pending) return
      if (automatic && previous?.key === boundaryKey) return
      const attempt = { key: boundaryKey, pending: true }
      attemptRef.current = attempt
      previousWheel.current = null
      const startedAt = performance.now()
      setRequest({ boundaryKey, automatic, status: 'loading' })
      try {
        onPrepare(automatic)
        await onLoad()
        if (attemptRef.current !== attempt) return
        const elapsed = performance.now() - startedAt
        readMs.current = Math.max(elapsed, (readMs.current + elapsed) / 2)
        setRequest({ boundaryKey, automatic, status: 'completed' })
      } catch {
        if (attemptRef.current === attempt) setRequest({ boundaryKey, automatic, status: 'failed' })
      } finally {
        attempt.pending = false
      }
    },
    [boundaryKey, loading, onLoad, onPrepare]
  )

  const onIntersection = useCallback<IntersectionObserverCallback>(
    entries => {
      if (entries.some(entry => entry.isIntersecting)) void load(true)
    },
    [load]
  )
  const automatic =
    hasMore &&
    !!viewport &&
    !suspended &&
    !manual &&
    !loading &&
    !failed &&
    !requestPending &&
    status !== 'failed' &&
    !!onLoad
  useIntersectionEvent(markerRef, onIntersection, {
    enabled: automatic,
    root: viewport,
    rootMargin: historyPrefetchMargin,
    threshold: 0,
  })
  useDOMEvent<WheelEvent>(
    viewport,
    'wheel',
    event => {
      if (!viewport || event.deltaY >= 0 || event.ctrlKey || !isConversationScrollInput(event)) {
        previousWheel.current = null
        return
      }
      const previous = previousWheel.current
      const top = viewport.scrollTop
      const elapsed = previous ? event.timeStamp - previous.time : 0
      // Accumulate travel across frames. A single wheel tick can include a
      // row-height correction and greatly overstate the reader's speed.
      if (previous && elapsed >= 0 && elapsed < WHEEL_SAMPLE_MS && top <= previous.top) return
      previousWheel.current = { top, time: event.timeStamp }
      if (!previous || top >= previous.top || elapsed <= 0 || elapsed > WHEEL_GAP_MS) return
      const speed = (previous.top - top) / elapsed
      const lead = Math.min(
        speed * (readMs.current + LAYOUT_LEAD_MS),
        MAX_PREFETCH_VIEWPORTS * viewport.clientHeight
      )
      if (top <= lead) void load(true)
    },
    { enabled: automatic, passive: true }
  )

  const busy = loading || requestPending
  const showAction =
    manual ||
    failed ||
    status === 'failed' ||
    (request && !request.automatic && busy) ||
    (currentRequest && (!currentRequest.automatic || (status === 'completed' && !loading)))
  const showProgress = hasMore && busy && !suspended && !showAction
  const onProgressVisibility = useCallback<IntersectionObserverCallback>(
    entries => setVisibleBoundary(entries.at(-1)?.isIntersecting ? boundaryKey : null),
    [boundaryKey]
  )
  // The desktop scrolls the whole content, including its controls. Internal
  // panes keep their controls in view throughout the request.
  useIntersectionEvent(markerRef, onProgressVisibility, {
    enabled: showProgress && externalViewport,
    root: viewport,
    rootMargin: '40px 0px 0px',
    threshold: 0,
  })
  const visible = showProgress && (!externalViewport || visibleBoundary === boundaryKey)
  // Keep the zero-height host mounted for the last page's exit transition.
  if (!hasMore && !request) return null
  // Keep the list offset stable across find toggles, including virtualized histories.
  const inline = manual && !externalViewport
  const action = hasMore && showAction && (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="load-older-runtime-transcript-button"
      disabled={!onLoad}
      aria-disabled={busy || !onLoad}
      onClick={() => void load(false)}
      className="pointer-events-auto flex h-11 items-center gap-2 rounded-md bg-background/95 px-4 text-xs text-text-secondary shadow-sm hover:bg-muted aria-disabled:opacity-60"
    >
      {busy && <span aria-hidden="true" className="conversation-history-spinner h-4 w-4" />}
      {busy
        ? t('workbench.loading_older_messages')
        : failed || status === 'failed'
          ? t('workbench.load_older_messages_failed')
          : t('workbench.load_older_messages')}
    </ControlButton>
  )
  return (
    <>
      {hasMore && (
        <div
          ref={bindMarker}
          data-testid="runtime-transcript-history-start"
          aria-busy={busy}
          className={externalViewport ? 'h-px shrink-0' : 'flex h-11 shrink-0 justify-center'}
        >
          {inline && action}
        </div>
      )}
      <div className="pointer-events-none sticky top-0 z-20 flex h-0 shrink-0 justify-center">
        <span
          role="status"
          aria-hidden={!visible}
          aria-label={t('workbench.loading_older_messages')}
          data-testid={showProgress ? 'runtime-transcript-history-loading' : undefined}
          className="conversation-history-progress mt-2 h-8 w-8 items-center justify-center rounded-full bg-background/95 text-text-secondary shadow-sm"
        >
          <span aria-hidden="true" className="conversation-history-spinner h-4 w-4" />
        </span>
      </div>
      {action &&
        !inline &&
        controlsTarget &&
        createPortal(
          <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center">
            {action}
          </div>,
          controlsTarget
        )}
    </>
  )
}

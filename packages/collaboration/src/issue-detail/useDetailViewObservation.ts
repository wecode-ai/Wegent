import { useCallback, useRef } from 'react'
import { useDocumentEvent, useIntersectionEvent } from '../dom-events'

export function useDetailViewObservation(onViewed?: () => void) {
  const panelRef = useRef<HTMLElement>(null)
  const observation = useRef<'hidden' | 'visible' | 'reported'>('hidden')
  const reportViewed = useCallback(() => {
    if (!onViewed || observation.current !== 'visible' || document.visibilityState !== 'visible')
      return
    observation.current = 'reported'
    onViewed()
  }, [onViewed])
  const observeVisibility = useCallback<IntersectionObserverCallback>(
    entries => {
      if (observation.current === 'reported') return
      const entry = entries.at(-1)
      observation.current =
        entry?.isIntersecting && entry.intersectionRatio > 0 ? 'visible' : 'hidden'
      reportViewed()
    },
    [reportViewed]
  )
  useIntersectionEvent(panelRef, observeVisibility, {
    enabled: Boolean(onViewed),
    threshold: 0.01,
  })
  useDocumentEvent('visibilitychange', reportViewed, { enabled: Boolean(onViewed) })
  return panelRef
}

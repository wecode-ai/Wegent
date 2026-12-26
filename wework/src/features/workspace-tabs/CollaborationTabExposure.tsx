import { trackBusinessEvent } from '@/telemetry/businessEvents'
import { useTelemetryEnabled } from '@/telemetry/client'
import {
  useDocumentEvent,
  useIntersectionEvent,
  useWindowEvent,
} from '@wegent/collaboration/dom-events'
import { useCallback, useRef, useState, type ComponentPropsWithoutRef } from 'react'

type Exposure = 'entry_visible' | 'assignment_visible'
type TextProps = ComponentPropsWithoutRef<'span'>

// Observe the actual label and badge independently: the strip scrolls horizontally.
function ExposedText({ step, ...props }: TextProps & { step: Exposure }) {
  const target = useRef<HTMLSpanElement>(null)
  const phase = useRef<'outside' | 'inside' | 'sent'>('outside')
  const [state, setState] = useState<'observing' | 'waiting' | 'reported'>('observing')
  const enabled = useTelemetryEnabled() && state !== 'reported'
  const waiting = enabled && state === 'waiting'
  const report = useCallback(() => {
    const node = target.current
    if (!enabled || phase.current !== 'inside' || !node?.isConnected) return
    if (
      document.visibilityState !== 'visible' ||
      !document.hasFocus() ||
      node.closest('[hidden], [aria-hidden="true"]') ||
      node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false
    ) {
      if (!waiting) setState('waiting')
      return
    }
    phase.current = 'sent'
    setState('reported')
    trackBusinessEvent('collaboration_funnel', { source: 'unknown', step })
  }, [enabled, step, waiting])
  const onIntersection = useCallback<IntersectionObserverCallback>(
    entries => {
      if (phase.current === 'sent') return
      const entry = entries.at(-1)
      phase.current =
        entry?.isIntersecting &&
        entry.intersectionRatio >= 0.5 &&
        entry.intersectionRect.width > 0 &&
        entry.intersectionRect.height > 0
          ? 'inside'
          : 'outside'
      if (phase.current === 'inside') report()
      else if (waiting) setState('observing')
    },
    // Re-observe on entering the wait so a foreground change before subscription isn't lost.
    [report, waiting]
  )
  useIntersectionEvent(target, onIntersection, { enabled, threshold: 0.5 })
  useDocumentEvent('visibilitychange', report, { enabled: waiting })
  useWindowEvent('focus', report, { enabled: waiting })
  return <span ref={target} {...props} />
}

export function WorkspaceTabText({ exposure, ...props }: TextProps & { exposure?: Exposure }) {
  return exposure ? <ExposedText step={exposure} {...props} /> : <span {...props} />
}

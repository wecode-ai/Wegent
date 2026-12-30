import { useClock } from '@wegent/collaboration/clock'
import { persistentLoop as loop } from '@wegent/collaboration/controls/persistentLoop'
import { useDocumentEvent, useIntersectionEvent } from '@wegent/collaboration/dom-events'
import { useMediaQuery } from '@wegent/collaboration/media-query'
import { useCallback, useRef, useState, type CSSProperties } from 'react'
import type { PersistentTurnTiming } from '@/features/workbench/runtimePaneStatus'
import { useTranslation } from '@/hooks/useTranslation'
import { formatDuration } from '../blocks/processingDuration'
import styles from './PersistentWorkingTimer.module.css'

const ICON_SIZE = 16
const PERIOD_MS = 2000
const FRAME_COUNT = 120
const COLUMNS = 12
const ROWS = FRAME_COUNT / COLUMNS

// A compact sheet keeps the full loop rasterized, even at 2x. A long strip
// forces Chromium to rasterize newly visible tiles on every lap.
let trace: { style: CSSProperties; transform: string[] } | undefined
function getTrace() {
  if (trace) return trace
  const width = COLUMNS * ICON_SIZE
  const height = ROWS * ICON_SIZE
  const transform: string[] = []
  const frames = Array.from({ length: FRAME_COUNT }, (_, frame) => {
    const x = (frame % COLUMNS) * ICON_SIZE
    const y = Math.floor(frame / COLUMNS) * ICON_SIZE
    transform.push(`translate(${-x}px, ${-y}px)`)
    return `<use href="#loop" x="${x}" y="${y}" stroke-dashoffset="${(-100 * frame) / FRAME_COUNT}"/>`
  })
  transform.push(transform[0])
  const mask = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="${height * 2}" viewBox="0 0 ${width} ${height}" fill="none" stroke="black" stroke-width="1.4" stroke-linecap="round" stroke-dasharray="22 78"><defs><path id="loop" pathLength="100" d="${loop}"/></defs>${frames.join('')}</svg>`
  trace = {
    transform,
    style: {
      maskImage: `url("data:image/svg+xml,${encodeURIComponent(mask)}")`,
      width: `${COLUMNS * 100}%`,
      height: `${ROWS * 100}%`,
    },
  }
  return trace
}

function useTraceRef() {
  const phase = useRef(0)
  return useCallback((element: HTMLSpanElement | null) => {
    if (!element) return
    const animation = element.animate(
      { transform: getTrace().transform },
      {
        duration: PERIOD_MS,
        iterations: Infinity,
        easing: `steps(${FRAME_COUNT}, end)`,
        // Keep step boundaries between refreshes on 60 and 120 Hz displays.
        delay: -4,
      }
    )
    if (phase.current) animation.currentTime = phase.current
    return () => {
      phase.current = Number(animation.currentTime) % PERIOD_MS
      animation.cancel()
    }
  }, [])
}

export function PersistentWorkingTimer({ timing }: { timing: PersistentTurnTiming }) {
  const { t, i18n } = useTranslation('chat')
  const iconRef = useRef<HTMLSpanElement>(null)
  const [inView, setInView] = useState(false)
  const observeIcon = useCallback<IntersectionObserverCallback>(entries => {
    const latest = entries.at(-1)
    if (latest) setInView(latest.isIntersecting)
  }, [])
  useIntersectionEvent(iconRef, observeIcon)
  const [hidden, setHidden] = useState(() => document.hidden)
  useDocumentEvent('visibilitychange', () => setHidden(document.hidden))
  const visible = inView && !hidden
  const sleeping = timing.state === 'sleeping'
  const motion = useMediaQuery('(prefers-reduced-motion: no-preference)')
  const showTrace = visible && !sleeping && motion
  const traceRef = useTraceRef()
  const time = sleeping ? timing.wakeAt : timing.startedAt
  const now = useClock(visible && time !== undefined, { until: sleeping ? time : undefined })
  const duration =
    time === undefined
      ? undefined
      : sleeping
        ? Math.ceil(Math.max(0, time - now) / 1000) * 1000
        : now - time

  return (
    <div
      role="timer"
      data-testid="persistent-working-timer"
      aria-label={
        sleeping
          ? t('assistant_status.persistent_sleeping')
          : t('assistant_status.persistent_working')
      }
      className="flex justify-center pb-2 select-none"
    >
      <span className="inline-flex h-8 items-center gap-2 rounded-full border border-border/50 bg-background px-3 text-sm font-normal text-text-primary shadow-sm dark:bg-surface">
        <span ref={iconRef} aria-hidden="true" className={styles.icon} data-sleeping={sleeping}>
          <svg
            viewBox="0 0 16 16"
            opacity={showTrace ? 0.48 : 1}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          >
            <path d={loop} />
          </svg>
          {showTrace && <span ref={traceRef} className={styles.trace} style={getTrace().style} />}
        </span>
        {sleeping ? t('assistant_status.sleeping') : t('assistant_status.working')}
        {duration !== undefined && (
          <span className="text-text-secondary tabular-nums">
            {formatDuration(duration, i18n.language)}
          </span>
        )}
      </span>
    </div>
  )
}

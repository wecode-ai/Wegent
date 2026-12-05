import type { ComponentPropsWithoutRef } from 'react'

import { cn } from '@/lib/utils'

// Preserve the original rounded 58ms frame interval and all 24 opacity samples.
const FRAME_COUNT = 24
const FRAME_INTERVAL_MS = Math.round(1400 / FRAME_COUNT)
const CYCLE_DURATION_MS = FRAME_INTERVAL_MS * FRAME_COUNT
const MIN_OPACITY = 0.21
const MAX_OPACITY = 1
const ANIMATION_NAME = 'wework-stepped-dot-frames'

function smoothstep(edge: number): number {
  return edge * edge * (3 - 2 * edge)
}

/**
 * Asymmetric envelope for a clockwise chase:
 * - [0.00, 0.24): fast ease-in-out rise to peak
 * - [0.24, 0.30): brief hold near peak
 * - [0.30, 0.84): slow smooth trailing decay
 * - [0.84, 1.00): low rest floor before the next rise
 */
function sampleCometEnvelope(progress: number): number {
  const t = ((progress % 1) + 1) % 1
  if (t < 0.24) return smoothstep(t / 0.24)
  if (t < 0.3) return 1
  if (t < 0.84) return 1 - smoothstep((t - 0.3) / 0.54)
  return 0
}

const DOT_CENTERS = [
  [4.8, 4.8],
  [11.2, 4.8],
  [11.2, 11.2],
  [4.8, 11.2],
] as const
const WAITING_DOT_CENTERS = [
  [8, 3.4],
  [12, 10.3],
  [4, 10.3],
] as const
const DOT_RADIUS = 1.95
const GOAL_PULSE = [1, 0.94, 0.7, 0.55, 0.7, 0.94, 1]
const ICON_SIZE = 16
const RASTER_SCALE = 2

function createDotWave(centers: readonly (readonly [number, number])[]) {
  return centers.map(([x, y], dotIndex) => {
    const samples = Array.from({ length: FRAME_COUNT }, (_, frame) => {
      const intensity = sampleCometEnvelope(frame / FRAME_COUNT - dotIndex / centers.length)
      return (MIN_OPACITY + (MAX_OPACITY - MIN_OPACITY) * intensity).toFixed(2)
    })
    return { x, y, radius: DOT_RADIUS, samples }
  })
}

const RUNNING_DOTS = createDotWave(DOT_CENTERS)
const WAITING_DOTS = createDotWave(WAITING_DOT_CENTERS)
const GOAL_DOTS = [
  ...RUNNING_DOTS,
  {
    x: 8,
    y: 8,
    radius: 2,
    samples: Array.from({ length: FRAME_COUNT }, (_, frame) => {
      const position = (frame / FRAME_COUNT) * (GOAL_PULSE.length - 1)
      const index = Math.floor(position)
      const start = GOAL_PULSE[index]
      return (start + (GOAL_PULSE[index + 1] - start) * (position - index)).toFixed(2)
    }),
  },
]
const frameMasks = new Map<typeof RUNNING_DOTS, string>()

function getFrameMask(dots: typeof RUNNING_DOTS): string | undefined {
  if (typeof CanvasRenderingContext2D === 'undefined') return undefined
  const cached = frameMasks.get(dots)
  if (cached) return cached

  // Share one alpha mask per variant. The compositor advances the strip as a single layer.
  const canvas = document.createElement('canvas')
  canvas.width = ICON_SIZE * RASTER_SCALE * FRAME_COUNT
  canvas.height = ICON_SIZE * RASTER_SCALE
  const context = canvas.getContext('2d')
  if (!context) return undefined
  context.scale(RASTER_SCALE, RASTER_SCALE)
  for (let frame = 0; frame < FRAME_COUNT; frame++) {
    for (const { x, y, radius, samples } of dots) {
      context.globalAlpha = Number(samples[frame])
      context.beginPath()
      context.arc(frame * ICON_SIZE + x, y, radius, 0, 2 * Math.PI)
      context.fill()
    }
  }
  const mask = `url(${canvas.toDataURL()})`
  frameMasks.set(dots, mask)
  return mask
}

const mountedSpinners = new Map<HTMLElement, HTMLElement>()
const visibleSpinners = new Map<HTMLElement, HTMLElement>()
let pausedPhase = 0
let startedAt: number | null = null
let lastTimelineTime = 0
let intersectionObserver: IntersectionObserver | null = null
let reducedMotionQuery: MediaQueryList | null = null
let globalListenersAttached = false

function isReducedMotionPreferred(): boolean {
  return reducedMotionQuery?.matches ?? false
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

function readTimelineTime(): number {
  const time = document.timeline?.currentTime
  if (typeof time === 'number') lastTimelineTime = time
  return lastTimelineTime
}

function readPhase(time: number): number {
  return (pausedPhase + (startedAt === null ? 0 : time - startedAt)) % CYCLE_DURATION_MS
}

function readFrameAnimation(spinner: HTMLElement): Animation | undefined {
  return spinner.getAnimations?.({ subtree: true }).find(animation => {
    const target = (animation.effect as KeyframeEffect | null)?.target
    return (
      (animation as CSSAnimation).animationName === ANIMATION_NAME &&
      target?.parentElement === spinner
    )
  })
}

function syncSpinner(spinner: HTMLElement, time: number, running: boolean) {
  spinner.dataset.animationRunning = String(running)
  const animation = readFrameAnimation(spinner)
  if (!animation) return

  const phase = readPhase(time)
  if (running) {
    animation.currentTime = phase
    animation.play()
    // All instances use the same document timeline, including later mounts.
    animation.startTime = time - phase
  } else {
    animation.pause()
    animation.currentTime = Math.floor(phase / FRAME_INTERVAL_MS) * FRAME_INTERVAL_MS
  }
}

function syncClock(time = readTimelineTime()) {
  const shouldTick = visibleSpinners.size > 0 && !isDocumentHidden() && !isReducedMotionPreferred()
  if (shouldTick === (startedAt !== null)) return
  if (shouldTick) {
    startedAt = time
  } else {
    pausedPhase = Math.floor(readPhase(time) / FRAME_INTERVAL_MS) * FRAME_INTERVAL_MS
    startedAt = null
  }
  for (const spinner of visibleSpinners.values()) syncSpinner(spinner, time, shouldTick)
}

function syncClockFromEvent() {
  syncClock()
}

function ensureObserver(): IntersectionObserver | null {
  if (intersectionObserver || typeof IntersectionObserver !== 'function') {
    return intersectionObserver
  }
  intersectionObserver = new IntersectionObserver(entries => {
    const time = readTimelineTime()
    for (const entry of entries) {
      const target = entry.target as HTMLElement
      const spinner = mountedSpinners.get(target)
      if (!spinner) continue
      if (entry.isIntersecting) {
        visibleSpinners.set(target, spinner)
        syncSpinner(spinner, time, startedAt !== null)
      } else {
        syncSpinner(spinner, time, false)
        visibleSpinners.delete(target)
      }
    }
    syncClock(time)
  })
  return intersectionObserver
}

function attachGlobalListeners() {
  if (globalListenersAttached || typeof window === 'undefined') return
  globalListenersAttached = true
  document.addEventListener('visibilitychange', syncClockFromEvent)
  if (typeof window.matchMedia === 'function') {
    reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    reducedMotionQuery.addEventListener('change', syncClockFromEvent)
  }
}

function detachGlobalListenersIfUnused() {
  if (mountedSpinners.size > 0 || !globalListenersAttached) return
  globalListenersAttached = false
  document.removeEventListener('visibilitychange', syncClockFromEvent)
  reducedMotionQuery?.removeEventListener('change', syncClockFromEvent)
  reducedMotionQuery = null
  intersectionObserver?.disconnect()
  intersectionObserver = null
}

function attachSteppedDotSpinner(element: HTMLSpanElement | null) {
  if (!element) return
  const spinner = element.querySelector<HTMLElement>('[data-stepped-dot-spinner]')
  if (!spinner) return

  mountedSpinners.set(element, spinner)
  attachGlobalListeners()
  syncSpinner(spinner, readTimelineTime(), false)

  const observer = ensureObserver()
  if (observer) {
    observer.observe(element)
  } else {
    visibleSpinners.set(element, spinner)
    const time = readTimelineTime()
    syncSpinner(spinner, time, startedAt !== null)
    syncClock(time)
  }

  return () => {
    observer?.unobserve(element)
    spinner.dataset.animationRunning = 'false'
    readFrameAnimation(spinner)?.pause()
    mountedSpinners.delete(element)
    visibleSpinners.delete(element)
    syncClock()
    detachGlobalListenersIfUnused()
  }
}

type SteppedDotSpinnerProps = Omit<ComponentPropsWithoutRef<'span'>, 'children'> & {
  waiting?: boolean
  goalCenterTestId?: string
}

/**
 * Native animations preserve the shared 24-frame clock without
 * renderer JavaScript callbacks or style writes for individual frames.
 */
export function SteppedDotSpinner({
  className,
  waiting = false,
  goalCenterTestId,
  'aria-hidden': ariaHidden = true,
  ...props
}: SteppedDotSpinnerProps) {
  const dots = waiting ? WAITING_DOTS : goalCenterTestId ? GOAL_DOTS : RUNNING_DOTS
  const maskImage = getFrameMask(dots)
  return (
    <span
      ref={attachSteppedDotSpinner}
      className={cn(
        'wework-stepped-dot-spinner-container inline-flex shrink-0 items-center justify-center align-middle [contain:strict]',
        className
      )}
      aria-hidden={ariaHidden}
      {...props}
    >
      <span
        className="wework-stepped-dot-spinner"
        data-stepped-dot-spinner
        data-frame-mask-ready={maskImage ? '' : undefined}
        aria-hidden="true"
      >
        <span
          className="wework-stepped-dot-spinner-frames"
          data-stepped-dot-frames
          style={{
            maskImage,
            width: `${FRAME_COUNT * 100}%`,
            animationDuration: `${CYCLE_DURATION_MS}ms`,
            animationTimingFunction: `steps(${FRAME_COUNT}, end)`,
          }}
        />
        {dots.map(({ x, y, radius, samples }, index) => (
          <span
            key={index}
            className="wework-stepped-dot-spinner-dot"
            data-stepped-dot={index < RUNNING_DOTS.length ? index : undefined}
            data-testid={index === RUNNING_DOTS.length ? goalCenterTestId : undefined}
            style={{
              left: `${((x - radius) / ICON_SIZE) * 100}%`,
              top: `${((y - radius) / ICON_SIZE) * 100}%`,
              width: `${((radius * 2) / ICON_SIZE) * 100}%`,
              height: `${((radius * 2) / ICON_SIZE) * 100}%`,
              opacity: samples[0],
            }}
          />
        ))}
      </span>
    </span>
  )
}

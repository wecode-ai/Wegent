import type { ComponentPropsWithoutRef } from 'react'

import { cn } from '@/lib/utils'

// Preserve the original rounded 58ms frame interval and all 24 opacity samples.
const FRAME_COUNT = 24
const FRAME_INTERVAL_MS = Math.round(1400 / FRAME_COUNT)
const CYCLE_DURATION_MS = FRAME_INTERVAL_MS * FRAME_COUNT
const DOT_COUNT = 4
const MIN_OPACITY = 0.21
const MAX_OPACITY = 1
const ANIMATION_NAME = 'wework-stepped-dot-opacity'

type OpacityTuple = readonly [string, string, string, string]
type DotTuple = readonly [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
interface Spinner {
  element: HTMLElement
  dots: DotTuple
}

function smoothstep(edge: number): number {
  return edge * edge * (3 - 2 * edge)
}

/**
 * Asymmetric comet envelope matching a smooth 4-dot clockwise chase:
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

const FRAME_TABLE: readonly OpacityTuple[] = Array.from({ length: FRAME_COUNT }, (_, frame) => {
  const baseProgress = frame / FRAME_COUNT
  const opacities = Array.from({ length: DOT_COUNT }, (_, dotIndex) => {
    const intensity = sampleCometEnvelope(baseProgress - dotIndex * 0.25)
    return (MIN_OPACITY + (MAX_OPACITY - MIN_OPACITY) * intensity).toFixed(2)
  })
  return [opacities[0], opacities[1], opacities[2], opacities[3]] as const
})

// Repeated positions in linear() hold each exact table value for one frame.
const DOT_TIMING_FUNCTIONS = Array.from({ length: DOT_COUNT }, (_, dot) => {
  const stops = FRAME_TABLE.map(
    (opacities, frame) =>
      `${opacities[dot]} ${(frame / FRAME_COUNT) * 100}% ${((frame + 1) / FRAME_COUNT) * 100}%`
  )
  return `linear(${stops.join(', ')})`
})
const DOT_CENTERS = [
  [4.8, 4.8],
  [11.2, 4.8],
  [11.2, 11.2],
  [4.8, 11.2],
] as const
const DOT_RADIUS = 1.95

const mountedSpinners = new Map<HTMLElement, Spinner>()
const visibleSpinners = new Map<HTMLElement, Spinner>()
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

function readOwnedAnimations(spinner: Spinner): Animation[] {
  // CSS still supplies the initial frame in non-animating DOM environments.
  if (typeof spinner.element.getAnimations !== 'function') return []
  return spinner.element.getAnimations({ subtree: true }).filter(animation => {
    const target = (animation.effect as KeyframeEffect | null)?.target
    return (
      (animation as CSSAnimation).animationName === ANIMATION_NAME &&
      spinner.dots.some(dot => dot === target)
    )
  })
}

function syncSpinner(spinner: Spinner, time: number, running: boolean) {
  spinner.element.dataset.animationRunning = String(running)
  const currentPhase = readPhase(time)
  const phase = running
    ? currentPhase
    : Math.floor(currentPhase / FRAME_INTERVAL_MS) * FRAME_INTERVAL_MS
  for (const animation of readOwnedAnimations(spinner)) {
    if (running) {
      animation.currentTime = phase
      animation.play()
      // All instances use the same document timeline, including later mounts.
      animation.startTime = time - phase
    } else {
      animation.pause()
      animation.currentTime = phase
    }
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

function readSpinner(element: HTMLElement): Spinner | null {
  const owner = element.querySelector<HTMLElement>('[data-stepped-dot-spinner]')
  const dots = owner?.querySelectorAll<HTMLElement>('[data-stepped-dot]')
  if (!owner || dots?.length !== DOT_COUNT) return null
  return { element: owner, dots: [dots[0], dots[1], dots[2], dots[3]] }
}

function attachSteppedDotSpinner(element: HTMLSpanElement | null) {
  if (!element) return
  const spinner = readSpinner(element)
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
    spinner.element.dataset.animationRunning = 'false'
    for (const animation of readOwnedAnimations(spinner)) animation.pause()
    mountedSpinners.delete(element)
    visibleSpinners.delete(element)
    syncClock()
    detachGlobalListenersIfUnused()
  }
}

type SteppedDotSpinnerProps = Omit<ComponentPropsWithoutRef<'span'>, 'children'>

/**
 * Native opacity animations preserve the shared 24-frame comet wave without
 * renderer JavaScript callbacks or style writes for individual frames.
 */
export function SteppedDotSpinner({
  className,
  'aria-hidden': ariaHidden = true,
  ...props
}: SteppedDotSpinnerProps) {
  const initialOpacities = FRAME_TABLE[0]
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
      <span className="wework-stepped-dot-spinner" data-stepped-dot-spinner aria-hidden="true">
        {/* Clockwise order: top-left, top-right, bottom-right, bottom-left */}
        {DOT_CENTERS.map(([x, y], index) => (
          <span
            key={index}
            className="wework-stepped-dot-spinner-dot"
            data-stepped-dot={index}
            style={{
              left: `${((x - DOT_RADIUS) / 16) * 100}%`,
              top: `${((y - DOT_RADIUS) / 16) * 100}%`,
              width: `${((DOT_RADIUS * 2) / 16) * 100}%`,
              height: `${((DOT_RADIUS * 2) / 16) * 100}%`,
              opacity: initialOpacities[index],
              animationDuration: `${CYCLE_DURATION_MS}ms`,
              animationTimingFunction: DOT_TIMING_FUNCTIONS[index],
            }}
          />
        ))}
      </span>
    </span>
  )
}

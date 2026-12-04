import type { ComponentPropsWithoutRef } from 'react'

import { cn } from '@/lib/utils'

// 24 precomputed frames across a 1.4s clockwise cycle (~17 FPS): reproduces the
// fast attack + slow trailing decay comet wave smoothly on a 16px icon while
// keeping Chromium's compositor idle between frames and avoiding SVG layout.
const FRAME_COUNT = 24
const CYCLE_DURATION_MS = 1400
const FRAME_INTERVAL_MS = Math.round(CYCLE_DURATION_MS / FRAME_COUNT)
const DOT_COUNT = 4
const MIN_OPACITY = 0.21
const MAX_OPACITY = 1

type OpacityTuple = readonly [string, string, string, string]

type CircleTuple = readonly [SVGCircleElement, SVGCircleElement, SVGCircleElement, SVGCircleElement]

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

const mountedSpinners = new Map<HTMLElement, CircleTuple>()
const visibleSpinners = new Map<HTMLElement, CircleTuple>()
let frameIndex = 0
let intervalId: number | null = null
let intersectionObserver: IntersectionObserver | null = null
let reducedMotionQuery: MediaQueryList | null = null
let globalListenersAttached = false

function isReducedMotionPreferred(): boolean {
  return reducedMotionQuery?.matches ?? false
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

function applyFrameToCircles(circles: CircleTuple, frame: number) {
  const opacities = FRAME_TABLE[frame]
  for (let i = 0; i < DOT_COUNT; i++) {
    circles[i].style.opacity = opacities[i]
  }
}

function advanceAllVisibleSpinners() {
  frameIndex = (frameIndex + 1) % FRAME_COUNT
  for (const circles of visibleSpinners.values()) {
    applyFrameToCircles(circles, frameIndex)
  }
}

function syncClock() {
  const shouldTick = visibleSpinners.size > 0 && !isDocumentHidden() && !isReducedMotionPreferred()
  if (shouldTick && intervalId === null) {
    intervalId = window.setInterval(advanceAllVisibleSpinners, FRAME_INTERVAL_MS)
  } else if (!shouldTick && intervalId !== null) {
    window.clearInterval(intervalId)
    intervalId = null
  }
}

function ensureObserver(): IntersectionObserver | null {
  if (intersectionObserver || typeof IntersectionObserver !== 'function') {
    return intersectionObserver
  }
  intersectionObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const target = entry.target as HTMLElement
      const circles = mountedSpinners.get(target)
      if (!circles) continue
      if (entry.isIntersecting) {
        visibleSpinners.set(target, circles)
        applyFrameToCircles(circles, frameIndex)
      } else {
        visibleSpinners.delete(target)
      }
    }
    syncClock()
  })
  return intersectionObserver
}

function attachGlobalListeners() {
  if (globalListenersAttached || typeof window === 'undefined') return
  globalListenersAttached = true
  document.addEventListener('visibilitychange', syncClock)
  if (typeof window.matchMedia === 'function') {
    reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    reducedMotionQuery.addEventListener('change', syncClock)
  }
}

function detachGlobalListenersIfUnused() {
  if (mountedSpinners.size > 0 || !globalListenersAttached) return
  globalListenersAttached = false
  document.removeEventListener('visibilitychange', syncClock)
  reducedMotionQuery?.removeEventListener('change', syncClock)
  reducedMotionQuery = null
  intersectionObserver?.disconnect()
  intersectionObserver = null
}

function readSpinnerCircles(element: HTMLElement): CircleTuple | null {
  const circles = element.querySelectorAll('circle')
  if (circles.length !== DOT_COUNT) return null
  return [circles[0], circles[1], circles[2], circles[3]]
}

function attachSteppedDotSpinner(element: HTMLSpanElement | null) {
  if (!element) return
  const circles = readSpinnerCircles(element)
  if (!circles) return

  mountedSpinners.set(element, circles)
  attachGlobalListeners()
  applyFrameToCircles(circles, frameIndex)

  const observer = ensureObserver()
  if (observer) {
    observer.observe(element)
  } else {
    visibleSpinners.set(element, circles)
    syncClock()
  }

  return () => {
    observer?.unobserve(element)
    mountedSpinners.delete(element)
    visibleSpinners.delete(element)
    syncClock()
    detachGlobalListenersIfUnused()
  }
}

type SteppedDotSpinnerProps = Omit<ComponentPropsWithoutRef<'span'>, 'children'>

/**
 * Low-CPU 2x2 dot chasing indicator driven by a single shared ~17 FPS comet wave.
 * Updates only circle opacity (no geometry/transform changes) so SVG layout is skipped
 * and Chromium's compositor can stay idle between frames.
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
        'inline-flex shrink-0 items-center justify-center align-middle [contain:strict]',
        className
      )}
      aria-hidden={ariaHidden}
      {...props}
    >
      <svg viewBox="0 0 16 16" className="h-full w-full" fill="currentColor" aria-hidden="true">
        {/* Clockwise order: top-left, top-right, bottom-right, bottom-left */}
        <circle cx="4.8" cy="4.8" r="1.95" style={{ opacity: initialOpacities[0] }} />
        <circle cx="11.2" cy="4.8" r="1.95" style={{ opacity: initialOpacities[1] }} />
        <circle cx="11.2" cy="11.2" r="1.95" style={{ opacity: initialOpacities[2] }} />
        <circle cx="4.8" cy="11.2" r="1.95" style={{ opacity: initialOpacities[3] }} />
      </svg>
    </span>
  )
}

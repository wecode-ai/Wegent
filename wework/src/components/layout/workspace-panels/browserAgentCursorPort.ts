import {
  notifyEmbeddedBrowserAgentCursorArrived,
  type EmbeddedBrowserAgentCursorEvent,
} from '@/lib/embedded-browser'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
export const CURSOR_FADE_MS = 180
const CURSOR_CURVE_THRESHOLD = 196
const CURSOR_SPRING_DAMPING = 0.9
const CURSOR_ARRIVAL_PROGRESS_THRESHOLD = 0.995
const CURSOR_SPRING_MAX_DURATION_MULTIPLIER = 1_400
const CURSOR_RIPPLE_SIZE_PX = 28
const CURSOR_RIPPLE_DURATION_MS = 380
const CURSOR_REDUCED_RIPPLE_DURATION_MS = 240
const CURSOR_PRESS_DURATION_MS = 160
const CURSOR_SETTLE_DURATION_MS = 1_410
const CURSOR_SETTLE_PERIOD_MS = 660
const CURSOR_SETTLE_MAX_ROTATION_DEG = 12.5
interface CursorPoint {
  x: number
  y: number
}

export function createBrowserAgentCursorPort() {
  let currentPoint: CursorPoint | null = null
  let animationFrame: number | null = null
  let acknowledgedSequence = 0
  let visible = false
  let currentLabel: string | null = null
  let lease: symbol | null = null
  const activeRipples = new Set<() => void>()
  function stop() {
    if (animationFrame !== null) window.cancelAnimationFrame(animationFrame)
    animationFrame = null
  }
  function clearRipples() {
    for (const removeRipple of Array.from(activeRipples)) {
      removeRipple()
    }
  }
  return {
    bind(
      element: HTMLDivElement,
      cursor: EmbeddedBrowserAgentCursorEvent | null,
      label: string,
      scale: number,
      ownsView: () => symbol | null
    ) {
      stop()
      const binding = Symbol('browser-agent-cursor')
      lease = binding
      const motionElement = element.firstElementChild
      if (!(motionElement instanceof HTMLDivElement)) return
      const ownership = ownsView()
      const isCurrent = () =>
        lease === binding && element.isConnected && ownership !== null && ownsView() === ownership
      const diagnostic = (stage: string, details: Record<string, unknown> = {}) => {
        if (import.meta.env.VITE_WEWORK_E2E !== 'true') return
        logRuntimeTaskCreateStage(`browser-cursor-${stage}`, {
          label,
          moveSequence: cursor?.moveSequence ?? null,
          current: isCurrent(),
          connected: element.isConnected,
          ...details,
        })
      }
      diagnostic('bind', { visible: cursor?.visible, hasOwnership: ownership !== null })
      let arrivalPending = false
      if (currentLabel !== label) {
        currentLabel = label
        acknowledgedSequence = 0
        currentPoint = null
        visible = false
        clearRipples()
      }
      const cleanup = () => {
        if (lease !== binding) return
        diagnostic('unbind', {
          animationPending: animationFrame !== null,
          arrivalPending,
        })
        lease = null
        stop()
        if (!element.isConnected) clearRipples()
      }
      if (!cursor || cursor.label !== label || !isCurrent()) {
        visible = false
        element.dataset.visible = 'false'
        element.style.opacity = '0'
        clearRipples()
        return cleanup
      }
      const scheduleArrival = () => {
        if (cursor.moveSequence <= acknowledgedSequence) {
          diagnostic('already-acknowledged', { acknowledgedSequence })
          return
        }
        const scheduledAt = performance.now()
        arrivalPending = true
        diagnostic('arrival-scheduled')
        // Finish the current DOM commit without competing for another timer turn.
        queueMicrotask(() => {
          arrivalPending = false
          if (!isCurrent()) return
          diagnostic('arrival-fired', { elapsedMs: performance.now() - scheduledAt })
          acknowledgedSequence = cursor.moveSequence
          void notifyEmbeddedBrowserAgentCursorArrived(label, cursor.moveSequence)
            .then(() => diagnostic('acknowledged', { elapsedMs: performance.now() - scheduledAt }))
            .catch(error => {
              diagnostic('acknowledgement-failed')
              console.error('Failed to acknowledge embedded browser agent cursor:', error)
            })
        })
      }
      const point: CursorPoint = {
        x: Math.max(0, cursor.x * scale),
        y: Math.max(0, cursor.y * scale),
      }

      if (!cursor.visible) {
        visible = false
        element.dataset.visible = 'false'
        element.style.opacity = '0'
        motionElement.style.transform = 'rotate(0deg) scale(1)'
        clearRipples()
        return cleanup
      }

      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
      const previous = currentPoint
      const distance = previous ? distanceBetween(previous, point) : 0
      const shouldMove =
        visible && previous !== null && cursor.animateMovement && !reducedMotion && distance >= 0.5
      const isNewMove = cursor.moveSequence > acknowledgedSequence
      const triggerArrivalFeedback = () => {
        if (!isNewMove) return
        spawnArrivalRipple(element.parentElement, point, reducedMotion, activeRipples)
        if (reducedMotion) return
        const settleStartedAt = performance.now()
        const animateSettle = (now: number) => {
          if (!isCurrent()) return
          const elapsedMs = Math.max(0, now - settleStartedAt)
          if (elapsedMs >= CURSOR_SETTLE_DURATION_MS) {
            animationFrame = null
            motionElement.style.transform = 'rotate(0deg) scale(1)'
            return
          }
          renderCursorSettle(motionElement, elapsedMs)
          animationFrame = window.requestAnimationFrame(animateSettle)
        }
        animationFrame = window.requestAnimationFrame(animateSettle)
      }

      visible = true
      element.dataset.visible = 'true'
      element.style.opacity = '1'

      const finishMovement = () => {
        animationFrame = null
        currentPoint = point
        renderCursor(element, motionElement, point, 0, 1)
        scheduleArrival()
        triggerArrivalFeedback()
      }
      if (!shouldMove || !previous) {
        finishMovement()
        return cleanup
      }

      const curved = distance > CURSOR_CURVE_THRESHOLD
      const control = curved ? curveControlPoint(previous, point, element.parentElement) : null
      const responseSeconds = curved ? Math.min(0.28, 0.21 + distance / 6_000) : 0.19
      const maxDurationMs = responseSeconds * CURSOR_SPRING_MAX_DURATION_MULTIPLIER
      // IPC delivery and renderer commits can consume the entire motion budget.
      const eventAgeMs = Math.max(0, Date.now() - cursor.createdAtUnixMs)
      if (eventAgeMs >= maxDurationMs) {
        finishMovement()
        return cleanup
      }
      const startedAt = performance.now() - eventAgeMs
      const animate = (now: number) => {
        if (!isCurrent()) return
        const elapsedMs = Math.max(0, now - startedAt)
        const progress = Math.min(
          1,
          springProgress(elapsedMs, responseSeconds, CURSOR_SPRING_DAMPING)
        )
        const nextPoint = control
          ? quadraticPoint(previous, control, point, progress)
          : interpolatePoint(previous, point, progress)
        const motionAmount = Math.sin(Math.min(1, progress) * Math.PI)
        const tangent = control
          ? quadraticTangent(previous, control, point, progress)
          : { x: point.x - previous.x, y: point.y - previous.y }
        const rotation = Math.max(
          -9,
          Math.min(9, (Math.atan2(tangent.y, tangent.x) * 180) / Math.PI / 8)
        )
        currentPoint = nextPoint
        renderCursor(element, motionElement, nextPoint, rotation, 1 - motionAmount * 0.12)
        if (progress >= CURSOR_ARRIVAL_PROGRESS_THRESHOLD || elapsedMs >= maxDurationMs) {
          finishMovement()
          return
        }
        animationFrame = window.requestAnimationFrame(animate)
      }
      animationFrame = window.requestAnimationFrame(animate)

      return cleanup
    },
  }
}

function spawnArrivalRipple(
  container: HTMLElement | null,
  point: CursorPoint,
  reducedMotion: boolean,
  activeRipples: Set<() => void>
) {
  if (!container || !container.isConnected) return
  const ripple = container.ownerDocument.createElement('div')
  const radius = CURSOR_RIPPLE_SIZE_PX / 2
  ripple.dataset.testid = 'workspace-browser-agent-cursor-ripple'
  ripple.setAttribute('aria-hidden', 'true')
  Object.assign(ripple.style, {
    position: 'absolute',
    left: `${roundCursorValue(point.x - radius)}px`,
    top: `${roundCursorValue(point.y - radius)}px`,
    width: `${CURSOR_RIPPLE_SIZE_PX}px`,
    height: `${CURSOR_RIPPLE_SIZE_PX}px`,
    borderRadius: '9999px',
    border: '2px solid rgb(59 130 246 / 85%)',
    backgroundColor: 'rgb(59 130 246 / 18%)',
    boxShadow: '0 0 10px rgb(59 130 246 / 45%)',
    pointerEvents: 'none',
    willChange: 'transform, opacity',
  })
  container.appendChild(ripple)
  const durationMs = reducedMotion ? CURSOR_REDUCED_RIPPLE_DURATION_MS : CURSOR_RIPPLE_DURATION_MS
  let fallbackTimer: number | null = null
  const remove = () => {
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    activeRipples.delete(remove)
    ripple.remove()
  }
  activeRipples.add(remove)
  fallbackTimer = window.setTimeout(remove, durationMs + 80)
  if (typeof ripple.animate === 'function') {
    const keyframes = reducedMotion
      ? [{ opacity: 0.75 }, { opacity: 0 }]
      : [
          { transform: 'scale(0.35)', opacity: 0.92 },
          { transform: 'scale(1.65)', opacity: 0 },
        ]
    const animation = ripple.animate(keyframes, {
      duration: durationMs,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'forwards',
    })
    animation.onfinish = remove
    animation.oncancel = remove
  }
}

function renderCursorSettle(motionElement: HTMLDivElement, elapsedMs: number) {
  const pressScale =
    elapsedMs < CURSOR_PRESS_DURATION_MS
      ? 1 - 0.16 * Math.sin((elapsedMs / CURSOR_PRESS_DURATION_MS) * Math.PI)
      : 1
  const envelope = Math.sin(Math.min(1, elapsedMs / CURSOR_SETTLE_DURATION_MS) * Math.PI)
  const rotation =
    CURSOR_SETTLE_MAX_ROTATION_DEG *
    Math.sin((elapsedMs / CURSOR_SETTLE_PERIOD_MS) * Math.PI * 2) *
    envelope
  motionElement.style.transform = `rotate(${roundCursorValue(rotation)}deg) scale(${roundCursorValue(pressScale)})`
}

function renderCursor(
  element: HTMLDivElement,
  motionElement: HTMLDivElement,
  point: CursorPoint,
  rotation: number,
  stretch: number
) {
  element.style.transform = `translate3d(${roundCursorValue(point.x - 3)}px, ${roundCursorValue(point.y - 3)}px, 0)`
  motionElement.style.transform = `rotate(${roundCursorValue(rotation)}deg) scale(${roundCursorValue(2 - stretch)}, ${roundCursorValue(stretch)})`
}

function springProgress(elapsedMs: number, responseSeconds: number, dampingFraction: number) {
  const elapsedSeconds = elapsedMs / 1_000
  const angularFrequency = (Math.PI * 2) / responseSeconds
  const dampedFrequency = angularFrequency * Math.sqrt(1 - dampingFraction ** 2)
  const envelope = Math.exp(-dampingFraction * angularFrequency * elapsedSeconds)
  const dampingRatio = dampingFraction / Math.sqrt(1 - dampingFraction ** 2)
  return (
    1 -
    envelope *
      (Math.cos(dampedFrequency * elapsedSeconds) +
        dampingRatio * Math.sin(dampedFrequency * elapsedSeconds))
  )
}

function curveControlPoint(
  start: CursorPoint,
  end: CursorPoint,
  container: HTMLElement | null
): CursorPoint {
  const distance = distanceBetween(start, end)
  const midpoint = interpolatePoint(start, end, 0.5)
  const normal = {
    x: -(end.y - start.y) / distance,
    y: (end.x - start.x) / distance,
  }
  const bend = Math.min(112, distance * 0.18)
  const direction = end.x >= start.x ? -1 : 1
  const width = container?.clientWidth ?? Number.POSITIVE_INFINITY
  const height = container?.clientHeight ?? Number.POSITIVE_INFINITY
  return {
    x: Math.max(0, Math.min(width, midpoint.x + normal.x * bend * direction)),
    y: Math.max(0, Math.min(height, midpoint.y + normal.y * bend * direction)),
  }
}

function quadraticPoint(
  start: CursorPoint,
  control: CursorPoint,
  end: CursorPoint,
  progress: number
): CursorPoint {
  const inverse = 1 - progress
  return {
    x: inverse ** 2 * start.x + 2 * inverse * progress * control.x + progress ** 2 * end.x,
    y: inverse ** 2 * start.y + 2 * inverse * progress * control.y + progress ** 2 * end.y,
  }
}

function quadraticTangent(
  start: CursorPoint,
  control: CursorPoint,
  end: CursorPoint,
  progress: number
): CursorPoint {
  return {
    x: 2 * (1 - progress) * (control.x - start.x) + 2 * progress * (end.x - control.x),
    y: 2 * (1 - progress) * (control.y - start.y) + 2 * progress * (end.y - control.y),
  }
}

function interpolatePoint(start: CursorPoint, end: CursorPoint, progress: number): CursorPoint {
  return {
    x: start.x + (end.x - start.x) * progress,
    y: start.y + (end.y - start.y) * progress,
  }
}

function distanceBetween(start: CursorPoint, end: CursorPoint) {
  return Math.hypot(end.x - start.x, end.y - start.y)
}

function roundCursorValue(value: number) {
  return Math.round(value * 1_000) / 1_000
}

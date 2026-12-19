import { useRef, useState, type PointerEvent } from 'react'
import { useWindowEvent } from '../dom-events'
import type { ModelSelectorProps } from './model-selector-types'
import { isSameModelSelection } from './model-ui'
import type { PersistentModeControl } from './PersistentModeButton'
import { pullContact, pullGap, pullLensPath } from './persistentPullGeometry'

const pullDistance = 80
const retreatDistance = 7
export const persistentHoldMs = 1000
export type PullStage = 'idle' | 'pulling' | 'holding' | 'ready'

interface Pull {
  pointerId: number
  end: number
  direction: number
  model: ModelSelectorProps['selectedModel']
  reasoning?: string
  startedAt?: number
  slider: HTMLDivElement
  track: HTMLElement
  gap?: number
  position?: number
  stage: PullStage
}

export interface PersistentPullCallbacks {
  onCommitDrag?: () => void
  onCancelDrag?: () => void
}

export function usePersistentPull(
  mode: PersistentModeControl | undefined,
  model: ModelSelectorProps['selectedModel'],
  reasoning: string | undefined,
  canPull = Boolean(mode),
  callbacks?: PersistentPullCallbacks
) {
  const pull = useRef<Pull | null>(null)
  const lens = useRef<SVGPathElement>(null)
  const [stage, setStage] = useState<PullStage>('idle')
  const [hasOrbit, setHasOrbit] = useState(false)

  function transition(drag: Pull, next: PullStage) {
    if (drag.stage === next) return
    drag.stage = next
    setStage(next)
  }

  function paint(drag: Pull, gap: number) {
    if (gap === drag.gap) return
    drag.gap = gap
    const contact = pullContact(gap)
    if (!hasOrbit && contact > 0) setHasOrbit(true)
    drag.slider.style.setProperty('--pull-gap', gap + 'px')
    drag.slider.style.setProperty('--pull-contact', String(contact))
    lens.current?.setAttribute('d', pullLensPath(gap))
  }

  function reset(commit = false) {
    const drag = pull.current
    if (!drag) return
    drag.track.style.removeProperty('--drag-x')
    drag.track.removeAttribute('data-moving')
    drag.slider.style.removeProperty('--pull-gap')
    drag.slider.style.removeProperty('--pull-contact')
    transition(drag, 'idle')
    if (hasOrbit) setHasOrbit(false)
    pull.current = null
    if (commit) callbacks?.onCommitDrag?.()
    else callbacks?.onCancelDrag?.()
  }

  // The SDK captures the pointer even if the value is already at its maximum.
  // Keep the raw grab position independent of the SDK's rounded value changes.
  function start(event: PointerEvent<HTMLDivElement>) {
    const pointerType: string = event.pointerType
    const isSecondary = !event.isPrimary && pointerType !== 'mouse' && pointerType !== ''
    if (mode?.active || isSecondary || event.button !== 0) return
    const target = event.target as HTMLElement
    const control = target.closest('[data-slot="slider-control"]')
    const track = control?.querySelector<HTMLElement>('[data-slot="slider-track"]')
    if (!track) return
    const thumb = target.closest('[data-slot="slider-thumb"]')?.getBoundingClientRect()
    const rtl = getComputedStyle(track).direction === 'rtl'
    const bounds = track.getBoundingClientRect()
    const grab = thumb
      ? thumb.left + thumb.width / 2
      : Math.max(bounds.left, Math.min(event.clientX, bounds.right))
    pull.current = {
      pointerId: event.pointerId,
      end: (rtl ? bounds.left : bounds.right) + (event.clientX - grab),
      direction: rtl ? -1 : 1,
      model,
      reasoning,
      slider: event.currentTarget,
      track,
      stage: 'idle',
    }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const drag = pull.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const distance = (event.clientX - drag.end) * drag.direction
    if (!mode || mode.active || distance <= 0) {
      drag.startedAt = undefined
      transition(drag, 'idle')
      if (mode && !mode.active && drag.position !== distance) {
        if (drag.position === undefined) drag.track.setAttribute('data-moving', '')
        drag.position = distance
        drag.track.style.setProperty('--drag-x', `max(0px, calc(100% + ${distance}px))`)
      }
      return
    }

    if (drag.position !== undefined) {
      drag.track.removeAttribute('data-moving')
      drag.position = undefined
    }
    if (distance <= pullDistance - retreatDistance) drag.startedAt = undefined
    if (drag.startedAt === undefined && distance >= pullDistance) drag.startedAt = performance.now()
    if (drag.startedAt !== undefined && drag.stage === 'ready') return
    paint(drag, pullGap(Math.min(distance / pullDistance, 1)))
    transition(drag, drag.startedAt === undefined ? 'pulling' : 'holding')
  }

  function finish(event: Pick<PointerEvent, 'pointerId' | 'type' | 'clientX'>) {
    const drag = pull.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const shouldActivatePersistent =
      event.type === 'pointerup' &&
      Boolean(mode) &&
      !mode?.active &&
      drag.startedAt !== undefined &&
      (event.clientX - drag.end) * drag.direction > pullDistance - retreatDistance &&
      performance.now() - drag.startedAt >= persistentHoldMs
    if (shouldActivatePersistent) {
      reset(false)
      mode!.toggle(isSameModelSelection(drag.model, model) ? drag.reasoning : undefined)
      return
    }
    reset(event.type === 'pointerup')
  }

  // The SDK flushes the last rounded value at document pointerup. Commit after
  // that flush so a persistent pull never persists an intermediate stop.
  const enabled = Boolean((canPull || mode) && !mode?.active)
  useWindowEvent('pointerup', finish, { enabled })
  useWindowEvent('blur', () => reset(false), { enabled })

  return {
    stage,
    hasOrbit,
    lens,
    isDragging() {
      return pull.current !== null
    },
    onFilled() {
      const drag = pull.current
      if (drag?.startedAt === undefined) return
      transition(drag, 'ready')
    },
    handlers: {
      onPointerDownCapture: start,
      onPointerMoveCapture: move,
      onPointerUpCapture: enabled ? undefined : finish,
      onPointerCancelCapture: finish,
      onLostPointerCapture: finish,
    },
  }
}

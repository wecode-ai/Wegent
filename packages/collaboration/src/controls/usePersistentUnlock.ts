import { useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { useWindowEvent } from '../dom-events'

const unlockDistance = 15
const clickTolerance = 4

type Grip = {
  id: number
  x: number
  center: number
  direction: 1 | -1
  button: HTMLButtonElement
  bounds?: DOMRect
  retreat: number
  position?: number
  index?: number
}

// Keep capture on the infinity button while the ordinary slider appears underneath.
export function usePersistentUnlock(
  active: boolean,
  count: number,
  commit: (index: number) => void
) {
  const grip = useRef<Grip | null>(null)
  const slider = useRef<HTMLDivElement>(null)
  const moved = useRef(false)
  const [pressed, setPressed] = useState(false)
  const [preview, setPreview] = useState<number>()

  function reset() {
    const drag = grip.current
    if (!drag) return
    drag.button.style.removeProperty('--retreat')
    slider.current?.style.removeProperty('--drag-x')
    grip.current = null
    setPreview(undefined)
    setPressed(false)
  }

  function start(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return
    moved.current = false
    if (!active || !count) return
    const button = event.currentTarget
    const bounds = button.getBoundingClientRect()
    button.setPointerCapture(event.pointerId)
    grip.current = {
      id: event.pointerId,
      x: event.clientX,
      retreat: 0,
      center: bounds.left + bounds.width / 2,
      direction: getComputedStyle(button).direction === 'rtl' ? -1 : 1,
      button,
    }
    setPressed(true)
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const drag = grip.current
    if (!drag || event.pointerId !== drag.id || !active) return
    const dx = event.clientX - drag.x
    if (Math.abs(dx) > clickTolerance) moved.current = true
    const pull = -dx * drag.direction
    const unlocked = pull >= unlockDistance
    const retreat = !unlocked && pull > 0 ? dx : 0
    let index: number | undefined
    if (unlocked) {
      // Measure the actual SDK track once, including its thumb insets and mobile padding.
      drag.bounds ??= slider.current
        ?.querySelector('[data-slot="slider-track"]')
        ?.getBoundingClientRect()
      const bounds = drag.bounds
      if (!bounds?.width) return
      const x = (drag.center + dx - bounds.left) / bounds.width
      const fraction = Math.max(0, Math.min(1, drag.direction === 1 ? x : 1 - x))
      if (drag.position !== fraction) {
        drag.position = fraction
        slider.current?.style.setProperty('--drag-x', fraction * 100 + '%')
      }
      index = Math.round(fraction * (count - 1))
    }
    if (drag.retreat !== retreat) {
      drag.retreat = retreat
      drag.button.style.setProperty('--retreat', retreat + 'px')
    }
    if (drag.index !== index) {
      drag.index = index
      setPreview(index)
    }
    return index
  }

  function finish(event: PointerEvent<HTMLButtonElement>) {
    if (grip.current?.id !== event.pointerId) return
    const index = event.type === 'pointerup' ? move(event) : undefined
    reset()
    if (index !== undefined) commit(index)
  }

  useWindowEvent('blur', reset, { enabled: pressed })
  return {
    slider,
    pressed: active && pressed,
    preview: active ? preview : undefined,
    handlers: {
      onPointerDown: start,
      onPointerMove: move,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onClickCapture(event: MouseEvent<HTMLButtonElement>) {
        if (moved.current && event.detail !== 0) {
          event.preventDefault()
          event.stopPropagation()
        }
      },
    },
  }
}

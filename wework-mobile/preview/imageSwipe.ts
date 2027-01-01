import type { TouchEvent } from 'react'

export function imageSwipeStep(dx: number, dy: number) {
  if (Math.abs(dx) > Math.max(40, Math.abs(dy) * 1.5)) return dx < 0 ? 1 : -1
}

// The WebView owns image zoom and receives touches before the native sheet.
export function imageSwipe(atFit: () => boolean, step: (delta: -1 | 1) => void) {
  let start: { x: number; y: number } | undefined

  function cancel({ currentTarget }: TouchEvent<HTMLDivElement>) {
    start = undefined
    currentTarget.style.transition = 'transform 140ms ease-out'
    currentTarget.style.transform = ''
  }

  return {
    onTouchStartCapture(event: TouchEvent<HTMLDivElement>) {
      const point = event.touches[0]
      // Leave the leading edge to the native back gesture.
      if (event.touches.length !== 1 || point.clientX <= 24 || !atFit()) return cancel(event)
      start = { x: point.clientX, y: point.clientY }
    },
    onTouchMoveCapture(event: TouchEvent<HTMLDivElement>) {
      if (!start) return
      if (event.touches.length !== 1) return cancel(event)
      const point = event.touches[0]
      const dx = point.clientX - start.x
      const dy = point.clientY - start.y
      if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) return cancel(event)
      if (Math.abs(dx) <= Math.max(6, Math.abs(dy) * 1.5)) return
      event.currentTarget.style.transition = 'none'
      event.currentTarget.style.transform = `translateX(${dx}px)`
    },
    onTouchEndCapture(event: TouchEvent<HTMLDivElement>) {
      if (!start) return
      const point = event.changedTouches[0]
      const dx = point.clientX - start.x
      const dy = point.clientY - start.y
      cancel(event)
      const delta = imageSwipeStep(dx, dy)
      if (delta && !event.touches.length && atFit()) step(delta)
    },
    onTouchCancelCapture: cancel,
  }
}

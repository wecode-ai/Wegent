import { useDOMEvent, useHorizontalScrollFade } from '@wegent/collaboration/dom-events'
import { useRef, useState, type ButtonHTMLAttributes } from 'react'

// Hand off the visible offset to native scrolling without jumping back to the first word.
function takeOverScroll(viewport: HTMLElement) {
  const line = viewport.firstElementChild
  if (!line || viewport.hasAttribute('data-manual-scroll')) return
  const offset = viewport.getBoundingClientRect().left - line.getBoundingClientRect().left
  viewport.setAttribute('data-manual-scroll', '')
  viewport.scrollTo({ left: offset })
}

/** Keep the titlebar button stationary while scrolling its single line of text. */
export function usePreviewTextScroll(open: () => void) {
  const [text, setText] = useState<HTMLSpanElement | null>(null)
  const drag = useRef<{ pointer: number; start: number; offset: number; moved: boolean } | null>(
    null
  )
  useHorizontalScrollFade(text)
  useDOMEvent<WheelEvent>(
    text?.parentElement ?? null,
    'wheel',
    event => {
      if (!text || event.ctrlKey || event.metaKey || event.defaultPrevented) return
      const vertical = Math.abs(event.deltaY) > Math.abs(event.deltaX)
      if (vertical && !event.shiftKey) return
      const delta = vertical ? event.deltaY : event.deltaX
      if (!delta || text.scrollWidth <= text.clientWidth) return
      event.preventDefault()
      takeOverScroll(text)
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? text.clientWidth : 1
      text.scrollBy({ left: delta * unit })
    },
    { passive: false }
  )

  const handlers: ButtonHTMLAttributes<HTMLButtonElement> = {
    onKeyDown(event) {
      if (event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
      if (!text || text.scrollWidth <= text.clientWidth) return
      event.preventDefault()
      event.stopPropagation()
      takeOverScroll(text)
      text.scrollBy({ left: (event.key === 'ArrowRight' ? 1 : -1) * text.clientWidth * 0.8 })
    },
    onPointerDown(event) {
      if (!event.isPrimary || event.button !== 0) return
      drag.current = null
      if (!text || text.scrollWidth <= text.clientWidth) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = {
        pointer: event.pointerId,
        start: event.clientX,
        offset: text.scrollLeft,
        moved: false,
      }
    },
    onPointerMove(event) {
      const press = drag.current
      if (!text || !press || press.pointer !== event.pointerId || !event.buttons) return
      const dx = event.clientX - press.start
      if (!press.moved && Math.abs(dx) < 5) return
      if (!press.moved) {
        takeOverScroll(text)
        press.offset = text.scrollLeft
        press.moved = true
      }
      text.scrollTo({ left: press.offset - dx })
    },
    onPointerCancel() {
      drag.current = null
    },
    onClick(event) {
      const dragged = drag.current?.moved
      drag.current = null
      if (event.detail && dragged) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      open()
    },
  }
  return { handlers, setText }
}

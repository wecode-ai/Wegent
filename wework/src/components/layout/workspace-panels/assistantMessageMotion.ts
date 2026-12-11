export interface AssistantMessageMotion {
  messageId: string
  origin: DOMRect
  expiresAt: number
}

export function createAssistantMessageMotion(
  messageId: string,
  origin: DOMRect
): AssistantMessageMotion {
  return { messageId, origin, expiresAt: performance.now() + 700 }
}

export function assistantMessageOrigin(editor: HTMLElement | null | undefined) {
  if (!editor?.isConnected || window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    return null
  const rect = editor.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? rect : null
}

export function animateAssistantMessage(row: HTMLElement, motion: AssistantMessageMotion) {
  if (
    motion.expiresAt <= performance.now() ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
    return
  let stopAnimation: (() => void) | undefined
  const frame = window.requestAnimationFrame(() => {
    const bubble = row.querySelector('[data-testid="user-message-content"]')?.parentElement
    if (!bubble) return
    const destination = bubble.getBoundingClientRect()
    if (!destination.width || !destination.height) return
    motion.expiresAt = 0

    // Keep the measured row in place and draw its motion above the scrollport and composer.
    const overlay = document.createElement('div')
    overlay.className = 'assistant-send-overlay'
    overlay.inert = true
    overlay.setAttribute('aria-hidden', 'true')
    Object.assign(overlay.style, {
      left: `${destination.left}px`,
      top: `${destination.top}px`,
      width: `${destination.width}px`,
    })
    const visual = bubble.cloneNode(true) as HTMLElement
    for (const element of visual.querySelectorAll(
      '[id], [data-testid], [data-message-selectable-text]'
    )) {
      element.removeAttribute('id')
      element.removeAttribute('data-testid')
      element.removeAttribute('data-message-selectable-text')
    }
    visual.classList.add('assistant-send-visual')
    overlay.append(visual)
    document.body.append(overlay)

    const x = motion.origin.right - destination.right
    const y = motion.origin.top - destination.top
    const scale = Math.min(1.15, Math.max(0.94, motion.origin.height / destination.height))
    const duration = 300
    const hidden = bubble.animate({ opacity: [0, 0] }, { duration })
    const animation = overlay.animate(
      [{ transform: `translate(${x}px, ${y}px) scaleY(${scale})` }, { transform: 'none' }],
      { duration, easing: 'cubic-bezier(0.19, 1, 0.22, 1)' }
    )
    stopAnimation = () => {
      animation.cancel()
      hidden.cancel()
      overlay.remove()
    }
    animation.onfinish = () => stopAnimation?.()
  })
  return () => {
    window.cancelAnimationFrame(frame)
    stopAnimation?.()
  }
}

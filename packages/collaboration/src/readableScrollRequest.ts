export interface ReadableScrollMemory {
  located: boolean
  cancelled: boolean
}

export interface ReadableScrollOptions {
  selector: string
  occlusionSelector?: string
  leadingContext?: { readonly current: HTMLElement | null }
  ready: boolean
}

function scrollViewport(container: HTMLElement): HTMLElement | null {
  for (let node: HTMLElement | null = container; node; node = node.parentElement) {
    const style = window.getComputedStyle(node)
    if (/^(auto|scroll)$/.test(style.overflowY || style.overflow)) return node
  }
  return null
}

export function scrollContentRoot(element: HTMLElement, viewport: HTMLElement): HTMLElement {
  let content = element
  while (content !== viewport && content.parentElement && content.parentElement !== viewport)
    content = content.parentElement
  return content
}

function readingBounds(viewport: HTMLElement | null, occlusionSelector?: string) {
  const rect = viewport?.getBoundingClientRect()
  const top = rect?.top ?? 0
  let bottom = rect?.bottom ?? window.innerHeight
  const occlusion = occlusionSelector
    ? viewport?.querySelector<HTMLElement>(occlusionSelector)
    : null
  const obstruction = occlusion?.getBoundingClientRect()
  if (obstruction && obstruction.height > 0) bottom = Math.min(bottom, obstruction.top)
  return { top, bottom, height: bottom - top, width: rect?.width ?? window.innerWidth }
}

function revealTarget(
  target: HTMLElement,
  viewport: HTMLElement | null,
  bounds: ReturnType<typeof readingBounds>
): DOMRect {
  target.scrollIntoView?.({
    behavior: 'instant',
    block: target.getBoundingClientRect().height > bounds.height ? 'start' : 'center',
  })
  if (viewport) {
    const rect = target.getBoundingClientRect()
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
      const top = bounds.top + (rect.height > bounds.height ? 0 : (bounds.height - rect.height) / 2)
      viewport.scrollTop += rect.top - top
    }
  }
  return target.getBoundingClientRect()
}

function isReadable(rect: DOMRect, bounds: ReturnType<typeof readingBounds>): boolean {
  return (
    rect.top >= bounds.top - 1 &&
    (rect.height <= bounds.height ? rect.bottom <= bounds.bottom + 1 : rect.top < bounds.bottom)
  )
}

/** Observe one native anchor until the reader cancels or the committed owner detaches. */
export function observeReadableScrollRequest(
  container: HTMLElement,
  { selector, occlusionSelector, ready, leadingContext }: ReadableScrollOptions,
  memory: ReadableScrollMemory,
  onLocated: () => void
): () => void {
  let disposed = false
  let frame = 0
  let anchor: HTMLElement | null = null
  const viewport = scrollViewport(container)
  const eventTarget = viewport ?? window

  const cleanup = () => {
    disposed = true
    window.cancelAnimationFrame(frame)
    resize.disconnect()
    mutations.disconnect()
    eventTarget.removeEventListener('wheel', cancel)
    eventTarget.removeEventListener('touchstart', cancelPointer)
    eventTarget.removeEventListener('pointerdown', cancelPointer)
    eventTarget.removeEventListener('keydown', cancelKey)
    window.removeEventListener('resize', schedule)
  }
  const cancel = () => {
    // Initial layout may still need a late obstruction to establish readable bounds.
    if (memory.located || !ready) {
      memory.cancelled = true
      cleanup()
    }
  }
  const cancelPointer = (event: Event) => {
    if (
      occlusionSelector &&
      event.target instanceof Element &&
      event.target.closest(occlusionSelector)
    )
      return
    cancel()
  }
  const cancelKey = (event: Event) => {
    const node = event.target instanceof HTMLElement ? event.target : null
    if (node?.closest('input, textarea, [contenteditable="true"]')) return
    if (
      ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(
        (event as KeyboardEvent).key
      )
    )
      cancel()
  }
  const locate = () => {
    frame = 0
    if (disposed || !ready) return
    if (!anchor || !container.contains(anchor)) {
      if (anchor) resize.unobserve(anchor)
      anchor = container.querySelector<HTMLElement>(selector)
      if (anchor) resize.observe(anchor)
    }
    if (!anchor) return
    const bounds = readingBounds(viewport, occlusionSelector)
    const rect = anchor.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0 || rect.height <= 0) return
    const before = viewport?.scrollTop
    // Align tall messages at the start. At the scroll limit, accept the closest readable position.
    const positioned =
      rect.height > bounds.height ? Math.abs(rect.top - bounds.top) <= 1 : isReadable(rect, bounds)
    const visible = memory.located && positioned ? rect : revealTarget(anchor, viewport, bounds)
    if (!isReadable(visible, bounds)) return
    // Include a related form above the message only when the source stays fully readable.
    const context = leadingContext?.current
    if (viewport && context && viewport.contains(context)) {
      const form = context.getBoundingClientRect()
      if (form.height > 0 && form.top < bounds.top && visible.bottom - form.top <= bounds.height)
        viewport.scrollTop += form.top - bounds.top
    }
    // Positioning can move a sticky overlay without resizing it. Check its settled bounds
    // only after our own scroll, leaving reader-initiated scrolling alone.
    if (occlusionSelector && viewport && viewport.scrollTop !== before) schedule()
    if (memory.located) return
    onLocated()
    memory.located = true
    mutations.disconnect()
  }
  const schedule = () => {
    if (!disposed && !frame) frame = window.requestAnimationFrame(locate)
  }
  const resize = new ResizeObserver(schedule)
  const mutations = new MutationObserver(schedule)
  // Siblings above the activity list can move the message without resizing the list.
  resize.observe(viewport ? scrollContentRoot(container, viewport) : container)
  if (viewport) resize.observe(viewport)
  const occlusion = occlusionSelector
    ? viewport?.querySelector<HTMLElement>(occlusionSelector)
    : null
  if (occlusion) resize.observe(occlusion)
  if (!memory.located) mutations.observe(container, { childList: true, subtree: true })
  eventTarget.addEventListener('wheel', cancel, { passive: true })
  eventTarget.addEventListener('touchstart', cancelPointer, { passive: true })
  eventTarget.addEventListener('pointerdown', cancelPointer, { passive: true })
  eventTarget.addEventListener('keydown', cancelKey)
  window.addEventListener('resize', schedule)
  // Defer native positioning until parent scroll resets have completed.
  schedule()
  return cleanup
}

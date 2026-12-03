// Markdown and its asynchronous viewers must prepare within the same viewport window.
function preRenderDistance(height: number): number {
  return Math.min(height, 1_600)
}

export function observeMarkdownViewport(
  root: HTMLElement | null,
  element: HTMLElement,
  callback: (entries: IntersectionObserverEntry[], refresh: () => void) => void
) {
  let observer: IntersectionObserver
  let margin: number
  function refresh() {
    observer.unobserve(element)
    observer.observe(element)
  }
  function updateMargin() {
    const distance = preRenderDistance(root?.getBoundingClientRect().height ?? window.innerHeight)
    if (margin === distance) return
    margin = distance
    observer?.disconnect()
    observer = new IntersectionObserver(entries => callback(entries, refresh), {
      root,
      rootMargin: distance + 'px 0px',
    })
    observer.observe(element)
  }
  updateMargin()
  const resize =
    root && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateMargin) : null
  if (root && resize) resize.observe(root)
  else window.addEventListener('resize', updateMargin)
  return () => {
    resize?.disconnect()
    window.removeEventListener('resize', updateMargin)
    observer.disconnect()
  }
}

export function isNearMarkdownViewport(rect: DOMRect, viewport: DOMRect): boolean {
  const distance = preRenderDistance(viewport.height)
  return (
    viewport.width > 0 &&
    viewport.height > 0 &&
    rect.width > 0 &&
    rect.bottom >= viewport.top - distance &&
    rect.top <= viewport.bottom + distance
  )
}

export function windowViewport(): DOMRect {
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight)
}

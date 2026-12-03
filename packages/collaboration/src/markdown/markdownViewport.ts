// Diagram viewers need time to render asynchronously before entering the viewport.
export const DIAGRAM_PRE_RENDER_DISTANCE = 1_600
function preRenderDistance(height: number): number {
  return Math.min(height, DIAGRAM_PRE_RENDER_DISTANCE)
}

export function observeMarkdownViewport(
  root: HTMLElement | null,
  element: HTMLElement,
  fixedDistance: number | undefined,
  callback: (entries: IntersectionObserverEntry[], refresh: () => void) => void
) {
  let observer: IntersectionObserver
  let margin: number
  function refresh() {
    observer.unobserve(element)
    observer.observe(element)
  }
  function updateMargin() {
    const distance =
      fixedDistance ?? preRenderDistance(root?.getBoundingClientRect().height ?? window.innerHeight)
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
  if (fixedDistance !== undefined) return () => observer.disconnect()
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

export function isNearMarkdownViewport(
  rect: DOMRect,
  viewport: DOMRect,
  fixedDistance?: number
): boolean {
  const distance = fixedDistance ?? preRenderDistance(viewport.height)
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

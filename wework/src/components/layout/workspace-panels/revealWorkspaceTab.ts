export function observeWorkspaceTab(tab: HTMLDivElement | null) {
  const viewport = tab?.parentElement
  if (!tab || !viewport) return
  const reveal = () => revealWorkspaceTab(viewport, tab)
  if (typeof ResizeObserver === 'undefined') return reveal()
  const observer = new ResizeObserver(reveal)
  observer.observe(viewport)
  observer.observe(tab)
  return () => observer.disconnect()
}

export function revealWorkspaceTab(
  viewport: HTMLElement | null,
  tab = viewport?.querySelector<HTMLElement>('[aria-selected="true"]')
) {
  if (!viewport || !tab) return
  const viewportRect = viewport.getBoundingClientRect()
  const tabRect = tab.getBoundingClientRect()
  if (tabRect.left < viewportRect.left || tabRect.width > viewportRect.width) {
    viewport.scrollLeft += tabRect.left - viewportRect.left
  } else if (tabRect.right > viewportRect.right)
    viewport.scrollLeft += tabRect.right - viewportRect.right
}

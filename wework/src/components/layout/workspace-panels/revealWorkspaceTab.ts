import { observeChildLayout } from '@wegent/collaboration/dom-events'

export function observeWorkspaceTab(tab: HTMLDivElement | null) {
  if (tab) return observeChildLayout(tab, viewport => revealWorkspaceTab(viewport, tab))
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

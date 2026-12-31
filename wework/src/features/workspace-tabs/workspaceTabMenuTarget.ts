import type { MenuPosition } from '@wegent/collaboration/controls/ActionMenu'

export interface TabMenuTarget extends MenuPosition {
  tabId?: string
}

// A sidebar view can have its own commands even when it has no open workspace tab.
export function workspaceTabMenuTarget(
  event: MouseEvent | KeyboardEvent,
  sidebarTab?: HTMLElement
): TabMenuTarget | undefined {
  if (event.defaultPrevented) return
  if (
    event instanceof KeyboardEvent &&
    event.key !== 'ContextMenu' &&
    !(event.shiftKey && event.key === 'F10')
  )
    return
  const trigger =
    sidebarTab ??
    (event.target instanceof Element
      ? event.target.closest<HTMLElement>('[role="tab"][data-workspace-tab-menu]')
      : null)
  if (!trigger) return
  event.preventDefault()
  const { left, bottom } = trigger.getBoundingClientRect()
  const x = event instanceof MouseEvent ? event.clientX : left + 12
  const y = event instanceof MouseEvent ? event.clientY : bottom + 4
  return {
    tabId: trigger.dataset.workspaceTabMenu,
    left: Math.max(8, Math.min(x, window.innerWidth - 196 - 8)),
    top: Math.max(8, Math.min(y, window.innerHeight - 112 - 8)),
  }
}

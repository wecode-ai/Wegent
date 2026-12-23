const SIDEBAR_DRAG_ACTIVATOR_SELECTOR = '[data-sidebar-drag-activator]'
const DELEGATED_DRAG_DISABLED_SELECTOR =
  '[data-delegated-child="true"], [data-delegated-drag-disabled="true"]'

export function isSidebarDragActivatorTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    !target.closest(DELEGATED_DRAG_DISABLED_SELECTOR) &&
    Boolean(target.closest(SIDEBAR_DRAG_ACTIVATOR_SELECTOR))
  )
}

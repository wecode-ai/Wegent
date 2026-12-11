const PAGE_ZOOM_KEYS = new Set(['+', '=', '-', '0'])

export function installPageZoomGuard(target: Document = document): () => void {
  // Keep Chromium from zooming the whole workbench while the application-level
  // font-size commands stay available. Modifier-assisted wheel events are left
  // alone: they are ordinary scrolling unless a specific surface owns them.
  const preventKeyboardZoom = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && PAGE_ZOOM_KEYS.has(event.key)) {
      event.preventDefault()
    }
  }

  target.addEventListener('keydown', preventKeyboardZoom)

  return () => {
    target.removeEventListener('keydown', preventKeyboardZoom)
  }
}

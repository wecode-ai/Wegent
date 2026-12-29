// A retained conversation may commit refs while its portal host is detached.
// Observe only that element until layout, without watching the whole document.
export function attachWhenConnected<T extends HTMLElement>(
  element: T | null,
  attach: (node: T) => (() => void) | undefined
) {
  if (!element) return
  if (element.isConnected) return attach(element)
  let cleanup: (() => void) | undefined
  let waiting = true
  const observer = new ResizeObserver(() => {
    if (!waiting || !element.isConnected) return
    waiting = false
    observer.disconnect()
    cleanup = attach(element)
  })
  observer.observe(element)
  return () => {
    waiting = false
    observer.disconnect()
    cleanup?.()
  }
}

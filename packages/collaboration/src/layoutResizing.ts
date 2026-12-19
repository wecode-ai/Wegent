type SettleCallback = () => void

interface HostWatcher {
  immediate: Set<SettleCallback>
  staggered: Set<SettleCallback>
  observer: MutationObserver | null
  staggerFrame: number | null
}

const hostWatchers = new WeakMap<HTMLElement, HostWatcher>()

/** Return `element` itself when it is an active layout-resizing host (O(1), no ancestor walk). */
export function getSelfLayoutResizingHost(element: Element | null | undefined): HTMLElement | null {
  return element instanceof HTMLElement && element.dataset.layoutResizing === 'true'
    ? element
    : null
}

/** Return the active layout-resizing host ancestor, if any. */
export function findLayoutResizingHost(element: Element | null | undefined): HTMLElement | null {
  if (!element) return null
  const self = getSelfLayoutResizingHost(element)
  if (self) return self
  return element.closest<HTMLElement>('[data-layout-resizing="true"]')
}

/**
 * Subscribe a one-shot callback to run after `host` clears `data-layout-resizing="true"`.
 * Shares a single MutationObserver per host so many windowed chunks do not multiply observers.
 */
export function onLayoutResizingSettled(
  host: HTMLElement,
  callback: SettleCallback,
  options?: { staggerFrame?: boolean }
): () => void {
  const stagger = options?.staggerFrame ?? false
  let watcher = hostWatchers.get(host)
  if (!watcher) {
    watcher = {
      immediate: new Set(),
      staggered: new Set(),
      observer: null,
      staggerFrame: null,
    }
    hostWatchers.set(host, watcher)
  }
  const bucket = stagger ? watcher.staggered : watcher.immediate
  bucket.add(callback)

  const cleanupIfEmpty = (current: HostWatcher) => {
    if (
      current.immediate.size === 0 &&
      current.staggered.size === 0 &&
      current.staggerFrame === null
    ) {
      current.observer?.disconnect()
      current.observer = null
      hostWatchers.delete(host)
    }
  }

  const ensureObserver = (activeWatcher: HostWatcher) => {
    if (activeWatcher.observer || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      if (host.dataset.layoutResizing === 'true') return
      observer.disconnect()
      if (activeWatcher.observer === observer) activeWatcher.observer = null

      const immediateCallbacks = Array.from(activeWatcher.immediate)
      activeWatcher.immediate.clear()
      for (const fn of immediateCallbacks) fn()

      if (activeWatcher.staggered.size > 0) {
        const runStaggered = () => {
          activeWatcher.staggerFrame = null
          if (host.dataset.layoutResizing === 'true') {
            if (activeWatcher.staggered.size > 0) ensureObserver(activeWatcher)
            else cleanupIfEmpty(activeWatcher)
            return
          }
          const staggeredCallbacks = Array.from(activeWatcher.staggered)
          activeWatcher.staggered.clear()
          for (const fn of staggeredCallbacks) fn()
          cleanupIfEmpty(activeWatcher)
        }
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          if (activeWatcher.staggerFrame !== null) {
            window.cancelAnimationFrame(activeWatcher.staggerFrame)
          }
          activeWatcher.staggerFrame = window.requestAnimationFrame(runStaggered)
        } else {
          runStaggered()
        }
      } else {
        cleanupIfEmpty(activeWatcher)
      }
    })
    activeWatcher.observer = observer
    observer.observe(host, {
      attributes: true,
      attributeFilter: ['data-layout-resizing'],
    })
  }

  ensureObserver(watcher)

  return () => {
    const current = hostWatchers.get(host)
    if (!current) return
    current.immediate.delete(callback)
    current.staggered.delete(callback)
    if (
      current.staggered.size === 0 &&
      current.staggerFrame !== null &&
      typeof window !== 'undefined'
    ) {
      window.cancelAnimationFrame(current.staggerFrame)
      current.staggerFrame = null
    }
    cleanupIfEmpty(current)
  }
}

/** Let the renderer paint first without waiting indefinitely for system-wide idle. */
export function scheduleDeferredLoad(
  callback: () => void,
  options: IdleRequestOptions = { timeout: 2000 }
): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const requestId = window.requestIdleCallback(callback, options)
    return () => window.cancelIdleCallback(requestId)
  }
  const timeoutId = window.setTimeout(callback, 0)
  return () => window.clearTimeout(timeoutId)
}

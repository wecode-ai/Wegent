type FrameMessageListener = (event: MessageEvent) => void

const listenersBySource = new Map<Window, Set<FrameMessageListener>>()

function dispatchFrameMessage(event: MessageEvent): void {
  const listeners = listenersBySource.get(event.source as Window)
  if (!listeners) return
  for (const listener of [...listeners]) if (listeners.has(listener)) listener(event)
}

/** Route a posted message only to the owners of its source window. */
export function subscribeFrameMessages(source: Window, listener: FrameMessageListener): () => void {
  if (!listenersBySource.size) window.addEventListener('message', dispatchFrameMessage)
  const listeners = listenersBySource.get(source) ?? new Set<FrameMessageListener>()
  listenersBySource.set(source, listeners)
  listeners.add(listener)
  return () => {
    if (!listeners.delete(listener) || listeners.size) return
    listenersBySource.delete(source)
    if (!listenersBySource.size) window.removeEventListener('message', dispatchFrameMessage)
  }
}

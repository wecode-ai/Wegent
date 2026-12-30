import { useCallback, useState, useSyncExternalStore } from 'react'
import { createBufferedStreamingTextStore } from './bufferedStreamingTextStore'

// Direct text comes from props. Only buffered appends need a changing snapshot.
const idleSnapshot = () => ''

export function useBufferedStreamingText(
  content: string,
  isStreaming: boolean,
  flushIntervalMs = 0
): string {
  const [store] = useState(() => createBufferedStreamingTextStore(content))
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener, content, isStreaming, flushIntervalMs),
    [store, content, isStreaming, flushIntervalMs]
  )
  const read = isStreaming ? store.getSnapshot : idleSnapshot
  const bufferedContent = useSyncExternalStore(subscribe, read, read)
  const canUseBufferedContent = isStreaming && (bufferedContent !== '' || flushIntervalMs <= 0)
  return canUseBufferedContent && content.startsWith(bufferedContent) ? bufferedContent : content
}

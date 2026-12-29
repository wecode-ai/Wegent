import { useCallback, useState, useSyncExternalStore } from 'react'
import { createBufferedStreamingTextStore } from './bufferedStreamingTextStore'

export function useBufferedStreamingText(
  content: string,
  isStreaming: boolean,
  flushIntervalMs = 0
): string {
  const [store] = useState(() => createBufferedStreamingTextStore(content))
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener, { content, isStreaming, flushIntervalMs }),
    [store, content, isStreaming, flushIntervalMs]
  )
  const read = isStreaming ? store.getSnapshot : () => content
  const bufferedContent = useSyncExternalStore(subscribe, read, read)
  const canUseBufferedContent = isStreaming && (bufferedContent !== '' || flushIntervalMs <= 0)
  return canUseBufferedContent && content.startsWith(bufferedContent)
    ? bufferedContent
    : content
}

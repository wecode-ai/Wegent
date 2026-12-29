import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { createBufferedStreamingTextStore } from './bufferedStreamingTextStore'

const idleSnapshot = () => ''

export function useBufferedStreamingText(
  content: string,
  isStreaming: boolean,
  flushIntervalMs = 0
): string {
  const [store] = useState(() => createBufferedStreamingTextStore(content))
  // Already batched text renders directly. Keep its committed baseline for
  // switching back to buffering without resubscribing on every delta.
  useEffect(() => {
    if (!isStreaming) store.publish(content)
  }, [store, isStreaming, content])
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener, content, flushIntervalMs),
    [store, content, flushIntervalMs]
  )
  const read = isStreaming ? store.getSnapshot : idleSnapshot
  const bufferedContent = useSyncExternalStore(
    isStreaming ? subscribe : subscribeIdleResource,
    read,
    read
  )
  const canUseBufferedContent = isStreaming && (bufferedContent !== '' || flushIntervalMs <= 0)
  return canUseBufferedContent && content.startsWith(bufferedContent) ? bufferedContent : content
}

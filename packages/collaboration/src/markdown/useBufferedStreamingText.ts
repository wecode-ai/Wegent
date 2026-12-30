import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { createBufferedStreamingTextStore } from './bufferedStreamingTextStore'

export interface StreamingProseSource {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => string | undefined
}

const idleSnapshot = () => ''

export function useBufferedStreamingText(
  content: string,
  isStreaming: boolean,
  flushIntervalMs = 0,
  prose?: StreamingProseSource
): string {
  const [store] = useState(() => createBufferedStreamingTextStore(content))
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener, content, isStreaming, flushIntervalMs),
    [store, content, isStreaming, flushIntervalMs]
  )
  // A published batch already has a deadline. Follow its source directly and
  // keep the last displayed value as the baseline when local buffering resumes.
  const read = prose?.getSnapshot ?? (isStreaming ? store.getSnapshot : idleSnapshot)
  const snapshot = useSyncExternalStore(
    prose?.subscribe ?? (isStreaming ? subscribe : subscribeIdleResource),
    read,
    read
  )
  const direct = prose ? (snapshot ?? content) : !isStreaming ? content : undefined
  useEffect(() => {
    if (direct !== undefined) store.commit(direct)
  }, [direct, store])
  if (direct !== undefined) return direct
  if (snapshot === undefined || (snapshot === '' && flushIntervalMs > 0)) return content
  return content.startsWith(snapshot) ? snapshot : content
}

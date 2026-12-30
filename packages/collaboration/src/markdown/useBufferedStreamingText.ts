import { useCallback, useState, useSyncExternalStore } from 'react'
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
    (notify: () => void) => {
      if (!prose) return store.subscribe(notify, content, isStreaming, flushIntervalMs)

      // Published text needs no local timer. Keep the baseline current even
      // when React coalesces notifications or switches back to local buffering.
      const sync = () => store.commit(prose.getSnapshot() ?? content)
      sync()
      return prose.subscribe(() => {
        sync()
        notify()
      })
    },
    [store, prose, content, isStreaming, flushIntervalMs]
  )
  const read = prose?.getSnapshot ?? (isStreaming ? store.getSnapshot : idleSnapshot)
  const snapshot = useSyncExternalStore(subscribe, read, read)
  if (prose) return snapshot ?? content
  if (!isStreaming) return content
  if (snapshot === undefined || (snapshot === '' && flushIntervalMs > 0)) return content
  return content.startsWith(snapshot) ? snapshot : content
}

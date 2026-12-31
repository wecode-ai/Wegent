import { useCallback, useState, useSyncExternalStore } from 'react'
import { isOversizedAtomicMarkdownChunk } from './assistantMarkdownWindowing'
import { isPlainContinuation } from './remarkPlainProse'
import { createBufferedStreamingTextStore } from './bufferedStreamingTextStore'

export interface StreamingProseSource {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => string | undefined
}

// The committed Markdown tail owns literal suffixes. Structural changes and
// rewrites must invalidate the whole source before a new tail can take over.
export function splitStreamingProse(prose: StreamingProseSource) {
  let base: string | undefined
  let previous: string | undefined
  let suffix = ''
  function read() {
    const current = prose.getSnapshot()
    if (current !== previous) {
      const validated = suffix && previous ? previous : base
      suffix = ''
      if (
        base && validated && current &&
        !isOversizedAtomicMarkdownChunk(current) &&
        current.startsWith(validated) &&
        isPlainContinuation(current.slice(validated.length))
      ) {
        suffix = current.slice(base.length)
      }
      previous = current
    }
    return suffix ? base : current
  }
  return {
    subscribe: prose.subscribe,
    getSnapshot: read,
    readSuffix() {
      read()
      return suffix
    },
    attach(source: string) {
      base = source
      previous = undefined
      suffix = ''
      return () => {
        base = undefined
        previous = undefined
        suffix = ''
      }
    },
  }
}

const idleSnapshot = () => ''

export function useBufferedStreamingText(
  content: string,
  isStreaming: boolean,
  flushIntervalMs = 0,
  prose?: StreamingProseSource,
  structure?: ReturnType<typeof splitStreamingProse>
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
  const read = structure?.getSnapshot ?? prose?.getSnapshot ?? (isStreaming ? store.getSnapshot : idleSnapshot)
  const snapshot = useSyncExternalStore(subscribe, read, read)
  if (prose) return snapshot ?? content
  if (!isStreaming) return content
  if (snapshot === undefined || (snapshot === '' && flushIntervalMs > 0)) return content
  return content.startsWith(snapshot) ? snapshot : content
}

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
  let textStart = 0
  let text: string | undefined
  function read() {
    const current = prose.getSnapshot()
    if (current !== previous) {
      const validated = text !== undefined ? previous : base
      text = undefined
      if (
        base && validated && current &&
        !isOversizedAtomicMarkdownChunk(current) &&
        current.startsWith(validated) &&
        isPlainContinuation(current.slice(validated.length))
      ) {
        // Include spaces hidden at the old boundary when the next word arrives.
        text = current.slice(textStart).trimEnd()
      }
      previous = current
    }
    return text !== undefined ? base : current
  }
  return {
    subscribe: prose.subscribe,
    getSnapshot: read,
    readText() {
      read()
      return text
    },
    attach(source: string, visible: string) {
      textStart = source.trimEnd().length - visible.length
      base = source
      previous = undefined
      text = undefined
      return () => {
        base = undefined
        previous = undefined
        text = undefined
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

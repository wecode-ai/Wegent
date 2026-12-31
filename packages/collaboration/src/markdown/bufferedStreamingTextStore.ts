import {
  cancelSafeAnimationFrame,
  requestSafeAnimationFrame,
  type SafeAnimationFrameHandle,
} from './safeAnimationFrame'

const noop = () => {}

/** One hook owns one deadline while streamed deltas replace its pending target. */
export function createBufferedStreamingTextStore(initialContent: string) {
  let snapshot = initialContent
  let pending: { content: string; notify: () => void } | undefined
  let frame: SafeAnimationFrameHandle | null = null
  let fallback: ReturnType<typeof setTimeout> | null = null
  let batch: ReturnType<typeof setTimeout> | null = null

  const cancel = () => {
    if (frame) cancelSafeAnimationFrame(frame)
    if (fallback !== null) clearTimeout(fallback)
    if (batch !== null) clearTimeout(batch)
    frame = null
    fallback = null
    batch = null
  }
  const flush = () => {
    cancel()
    if (!pending) return
    const { content, notify } = pending
    pending = undefined
    snapshot = content
    notify()
  }
  const scheduleFrame = () => {
    batch = null
    frame = requestSafeAnimationFrame(flush)
    fallback = setTimeout(flush, 100)
  }
  const cancelIfDetached = () => {
    if (!pending) cancel()
  }
  const unsubscribe = () => {
    if (!pending) return
    pending = undefined
    // Replacing the input within one commit must preserve its existing deadline.
    queueMicrotask(cancelIfDetached)
  }

  const commit = (content: string) => {
    if (frame !== null || batch !== null) cancel()
    snapshot = content
  }

  return {
    commit,
    getSnapshot: () => snapshot,
    subscribe(notify: () => void, content: string, isStreaming: boolean, flushIntervalMs: number) {
      if (
        !isStreaming ||
        content === snapshot ||
        (flushIntervalMs > 0 && !snapshot) ||
        !content.startsWith(snapshot)
      ) {
        // The caller already displays this value. Commit its baseline for the next append.
        commit(content)
        return noop
      }
      pending = { content, notify }
      if (frame === null && batch === null) {
        if (flushIntervalMs > 0) batch = setTimeout(scheduleFrame, flushIntervalMs)
        else scheduleFrame()
      }
      return unsubscribe
    },
  }
}

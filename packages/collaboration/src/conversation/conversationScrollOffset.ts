import { observeElementOffset } from '@tanstack/react-virtual'
import type { RefObject } from 'react'
import { onLayoutResizingSettled } from '../layoutResizing'
import {
  cancelSafeAnimationFrame,
  requestSafeAnimationFrame,
  type SafeAnimationFrameHandle,
} from '../markdown/safeAnimationFrame'
import {
  getConversationDiagnosticContext,
  isConversationDiagnosticsEnabled,
  recordConversationDiagnostic,
} from './conversationDiagnostics'
import type { ConversationMeasurements } from './conversationMeasurements'
import {
  isLayoutRestoreScrollWriteSource,
  observeConversationScrollIntentReset,
  observeConversationScrollWrites,
  SCROLLBAR_DRAG_POSITION_EVENT,
  type ConversationScrollWriteSource,
} from './conversationScrollWrite'
import type { ConversationVirtualizer } from './useConversationVirtualizer'

const MAX_RESTORES_PER_FRAME = 6
const sameOffset = (offset: number, previous?: number) =>
  previous !== undefined && Math.abs(offset - previous) < 0.5

/** Limit only external layout corrections. Measurements and user input stay synchronous. */
function createRestoreGuard(resume: () => void) {
  let frame: SafeAnimationFrameHandle | null = null
  let count = 0
  let previous: number | undefined
  let last: number | undefined
  let lastProgress = -1
  let yielded = false

  function reset() {
    if (frame) cancelSafeAnimationFrame(frame)
    frame = null
    count = 0
    previous = last = undefined
    yielded = false
  }

  function nextFrame() {
    const waiting = yielded
    frame = null
    reset()
    if (waiting) resume()
  }

  function allow(offset: number, measurements: ConversationMeasurements, element: HTMLElement) {
    if (yielded) return false
    const progress = measurements.progress
    if (lastProgress !== progress) previous = undefined
    const oscillating = sameOffset(offset, previous) && !sameOffset(offset, last)
    if (oscillating || count >= MAX_RESTORES_PER_FRAME) {
      yielded = true
      if (isConversationDiagnosticsEnabled()) {
        recordConversationDiagnostic('virtual-scroll-yield', {
          ...getConversationDiagnosticContext(element),
          scrollTop: offset,
          frameRestoreCount: count,
          measurementProgressVersion: progress,
          yieldReason: oscillating ? 1 : 2,
        })
      }
      return false
    }
    previous = lastProgress === progress ? last : undefined
    lastProgress = progress
    last = offset
    count++
    frame ??= requestSafeAnimationFrame(nextFrame)
    return true
  }

  return { allow, reset }
}

type ReadOffsetRef = RefObject<((offset: number) => void) | null>

/** Coalesce the final DOM position of each layout commit until its rows are measured. */
export function observeConversationScrollOffset(
  instance: ConversationVirtualizer,
  callback: (offset: number, scrolling: boolean) => void,
  measurements: ConversationMeasurements,
  readOffset: ReadOffsetRef
) {
  if (!instance.scrollElement) return
  const element = instance.scrollElement
  let acknowledged: number | undefined
  // A pending position without a source can only finish an interrupted write.
  // It never suppresses a native event after input or smooth navigation.
  let pending: { offset: number; source?: ConversationScrollWriteSource } | undefined
  let scrollEnded = false
  let queued = false
  let version = 0
  let cancelSettle: (() => void) | null = null
  const guard = createRestoreGuard(flush)

  function reset() {
    version++
    queued = false
    pending = undefined
    acknowledged = undefined
    scrollEnded = false
    guard.reset()
  }

  function waitForResize() {
    reset()
    cancelSettle ??= onLayoutResizingSettled(element, () => {
      cancelSettle = null
      reset()
      syncNow(element.scrollTop)
      instance.measure()
    })
  }

  // A resizeItem calculation needs the real offset even in the middle of a batch.
  function syncNow(offset: number) {
    if (element.dataset.layoutResizing === 'true') return waitForResize()
    pending = undefined
    scrollEnded = false
    if (!instance.isScrolling && offset === acknowledged) return
    acknowledged = offset
    callback(offset, false)
  }

  function flush(fromMicrotask = false) {
    if (queued || !pending) return
    if (!element.isConnected || !instance.options.enabled) return reset()
    if (element.dataset.layoutResizing === 'true') return waitForResize()
    const interrupted = pending.source === undefined
    const restore = pending.source !== undefined && isLayoutRestoreScrollWriteSource(pending.source)
    if ((restore || interrupted) && measurements.batch) {
      if (isConversationDiagnosticsEnabled()) {
        recordConversationDiagnostic('virtual-scroll-deferred', {
          ...getConversationDiagnosticContext(element),
          writeSource: pending.source,
          scrollTop: pending.offset,
          pendingRowCount: measurements.batch.rows.size,
        })
      }
      return
    }

    const offset = element.scrollTop
    // A native move can overtake the write before its first microtask. If we
    // publish it as our own, TanStack will discard the real event as spurious.
    // After a gesture even a subpixel change belongs to native scrolling.
    const matchesWrite = interrupted
      ? offset === pending.offset
      : sameOffset(offset, pending.offset)
    if (!matchesWrite && (fromMicrotask || interrupted)) return reset()
    // A clamped jump may have no event. After a deferred wait use the live
    // position, without treating it as the echo of an interrupted write.
    if (interrupted || !matchesWrite) {
      reset()
      if (instance.isScrolling || instance.scrollOffset !== offset) callback(offset, false)
      return
    }
    const moved = offset !== instance.scrollOffset
    if (restore && moved && !guard.allow(offset, measurements, element)) return
    const finish = scrollEnded && instance.isScrolling
    pending = undefined
    scrollEnded = false
    acknowledged = offset
    if (moved || finish) callback(offset, false)
  }

  function schedule() {
    if (queued) return
    queued = true
    const expected = version
    queueMicrotask(() => {
      if (version !== expected) return
      queued = false
      flush(true)
    })
  }

  readOffset.current = syncNow
  measurements.onDrain = flush
  measurements.onReset = reset

  const dispose = observeElementOffset(instance, (offset, scrolling) => {
    if (element.dataset.layoutResizing === 'true') return waitForResize()
    // The end of a deferred write must not evict the rows we are waiting for.
    if (pending?.source !== undefined && sameOffset(offset, pending.offset)) {
      if (!scrolling) scrollEnded = true
      return
    }
    if (sameOffset(offset, acknowledged)) {
      if (!scrolling && instance.isScrolling) callback(offset, false)
      return
    }
    reset()
    callback(offset, scrolling)
  })

  function takeOver() {
    const interrupted = pending
    reset()
    if (interrupted) {
      pending = { offset: interrupted.offset }
      schedule()
    }
  }

  const stopWrites = observeConversationScrollWrites(element, write => {
    if (element.dataset.layoutResizing === 'true') return waitForResize()
    if (!write.instant) return takeOver()
    if (!isLayoutRestoreScrollWriteSource(write.source)) {
      guard.reset()
      scrollEnded = false
    }
    pending = write
    schedule()
  })
  const stopInput = observeConversationScrollIntentReset(element, takeOver)
  const drag = () => {
    reset()
    callback(element.scrollTop, true)
  }
  element.addEventListener(SCROLLBAR_DRAG_POSITION_EVENT, drag)
  return () => {
    reset()
    cancelSettle?.()
    readOffset.current = null
    measurements.onDrain = measurements.onReset = undefined
    element.removeEventListener(SCROLLBAR_DRAG_POSITION_EVENT, drag)
    stopInput()
    stopWrites()
    dispose?.()
  }
}

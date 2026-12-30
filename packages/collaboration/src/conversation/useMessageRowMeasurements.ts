import { useCallback, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { flushSync } from 'react-dom'
import type { ConversationVirtualizer } from './useConversationVirtualizer'
import {
  cachedRowSize,
  type ConversationMeasurements,
  type MeasurementBatch,
} from './conversationMeasurements'
import type { VirtualMessageMeasurement } from './MessageList'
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

const initialBounds = new WeakMap<HTMLElement, DOMRect>()
const MEASUREMENT_FRAME_BUDGET_MS = 8

/** TanStack owns the observer, resize batching, and the only size writer. */
export function useMessageRowMeasure(
  onMeasurement?: (measurement: VirtualMessageMeasurement) => void,
  onMeasured?: (row: HTMLElement, width: number, size: number) => void,
  layoutWidth?: number
) {
  return useCallback(
    (
      row: HTMLElement,
      entry: ResizeObserverEntry | undefined,
      virtualizer: ConversationVirtualizer
    ) => {
      const index = Number(row.dataset.index)
      const observedBorder = entry?.borderBoxSize?.[0]
      // A deferred observation may still describe a placeholder at the current width.
      // Check a conflicting height against the live row before moving the reader.
      const previousSize = cachedRowSize(virtualizer, index)
      const border =
        layoutWidth && observedBorder && Math.round(observedBorder.inlineSize) !== layoutWidth
          ? undefined
          : observedBorder
      const rect =
        border && previousSize === Math.round(border.blockSize)
          ? null
          : (initialBounds.get(row) ?? row.getBoundingClientRect())
      if (!entry) initialBounds.delete(row)
      const width = rect?.width ?? border!.inlineSize
      const height = rect?.height ?? border!.blockSize
      const measuredSize = Math.round(height)
      if (width <= 0 || height <= 0) {
        return previousSize ?? virtualizer.options.estimateSize(index)
      }
      // Entries are delivered through rAF and may describe a placeholder that
      // has since rendered real Markdown, even at the same width. Only a live
      // DOM read may certify the geometry for conversation restoration.
      if (!border) onMeasured?.(row, width, measuredSize)
      if (!onMeasurement && !isConversationDiagnosticsEnabled()) return measuredSize
      if (previousSize !== measuredSize) {
        const item = virtualizer.measurementsCache[index]
        const previousTotalSize = virtualizer.getTotalSize()
        const details = {
          ...getConversationDiagnosticContext(row),
          rowIndex: index,
          previousSize: previousSize ?? null,
          measuredSize,
          sizeDelta: measuredSize - (previousSize ?? 0),
          estimatedSize: virtualizer.options.estimateSize(index),
          totalSize: previousTotalSize,
          rowStart: item?.start,
          rowEnd: item?.end,
          scrolling: virtualizer.isScrolling,
        }
        const messageId =
          row.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId ?? null
        queueMicrotask(() => {
          if (isConversationDiagnosticsEnabled())
            recordConversationDiagnostic('virtual-measurement', details)
          onMeasurement?.({
            messageId,
            previousSize: previousSize ?? null,
            measuredSize,
            previousTotalSize,
            nextTotalSize: virtualizer.getTotalSize(),
          })
        })
      }
      return measuredSize
    },
    [onMeasurement, onMeasured, layoutWidth]
  )
}

export function useMessageRowMeasurements(
  listRef: RefObject<HTMLDivElement | null>,
  virtualizer: ConversationVirtualizer,
  enabled: boolean,
  coordinator: ConversationMeasurements,
  hasReaderAnchor?: () => boolean
) {
  const scheduledFrame = useRef<SafeAnimationFrameHandle | null>(null)
  const initializedList = useRef<HTMLDivElement | null>(null)
  const measureRows = useCallback(
    (rows: HTMLElement[], onComplete?: () => void, onBeforeYield?: () => void) => {
      if (!enabled) return
      const queued = coordinator.batch
      if (queued) {
        rows.forEach(row => queued.rows.add(row))
        if (onComplete) queued.completions.add(onComplete)
        if (onBeforeYield) queued.beforeYield.add(onBeforeYield)
        return
      }
      const batch: MeasurementBatch = {
        rows: new Set(rows),
        completions: new Set(onComplete ? [onComplete] : []),
        beforeYield: new Set(onBeforeYield ? [onBeforeYield] : []),
      }
      coordinator.batch = batch
      const batchCreatedAt = isConversationDiagnosticsEnabled() ? performance.now() : 0
      const recordBatch = (yielded: boolean) => {
        if (!batchCreatedAt || !isConversationDiagnosticsEnabled()) return
        recordConversationDiagnostic('virtual-measurement-batch', {
          ...getConversationDiagnosticContext(listRef.current),
          pendingRowCount: batch.rows.size,
          batchWaitMs: performance.now() - batchCreatedAt,
          yielded,
          rangeStart: virtualizer.range?.startIndex,
          rangeEnd: virtualizer.range?.endIndex,
        })
      }
      let frameStartedAt: number
      // New rows can enter the range after every measurement. Finish the React
      // commit before publishing sizes, then yield between batches when needed.
      const measureBatch = () => {
        if (coordinator.batch !== batch) return
        const list = listRef.current
        if (!list?.isConnected || !virtualizer.options.enabled) {
          coordinator.batch = null
          return
        }
        const attached = [...batch.rows].filter(row => list.contains(row))
        batch.rows.clear()
        if (attached.length)
          flushSync(() => {
            const resizing = batch.completions.size > 0
            if (!resizing && !hasReaderAnchor?.()) {
              measureAttachedRows(attached, list, listRef, virtualizer, coordinator)
              return
            }
            // Layout already restores the reader's text (or a resizing column)
            // before paint. Do not move it again for each measured row. Keep
            // TanStack's structural anchor for prepends and unanchored reads.
            const adjust = virtualizer.shouldAdjustScrollPositionOnItemSizeChange
            const threshold = virtualizer.options.scrollEndThreshold
            virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false
            if (resizing) virtualizer.setOptions({ ...virtualizer.options, scrollEndThreshold: -1 })
            try {
              measureAttachedRows(attached, list, listRef, virtualizer, coordinator)
            } finally {
              virtualizer.shouldAdjustScrollPositionOnItemSizeChange = adjust
              if (resizing)
                virtualizer.setOptions({ ...virtualizer.options, scrollEndThreshold: threshold })
            }
          })
        if (coordinator.batch !== batch) return
        // Measurements can expose more rows in the synchronous commit. Keep the
        // same batch open until those rows have also been measured.
        if (batch.rows.size > 0) {
          scheduleBatch()
          return
        }
        coordinator.batch = null
        batch.completions.forEach(complete => complete())
        recordBatch(false)
        // Notify after batch.completions so resize completions can open a new batch
        // before deferred scroll offsets flush.
        if (!coordinator.batch) coordinator.onDrain?.()
      }
      const beginFrame = () => {
        if (coordinator.batch !== batch) return
        scheduledFrame.current = null
        frameStartedAt = performance.now()
        measureBatch()
      }
      const scheduleBatch = () => {
        if (performance.now() - frameStartedAt >= MEASUREMENT_FRAME_BUDGET_MS) {
          // Incomplete geometry can be painted while the next frame waits.
          // Reconcile its viewport without completing the measurement batch.
          batch.beforeYield.forEach(reconcile => reconcile())
          if (coordinator.batch !== batch) return
          recordBatch(true)
          scheduledFrame.current = requestSafeAnimationFrame(beginFrame)
        } else queueMicrotask(measureBatch)
      }
      queueMicrotask(beginFrame)
    },
    [coordinator, enabled, hasReaderAnchor, listRef, virtualizer]
  )

  useLayoutEffect(
    () => () => {
      coordinator.batch = null
      if (scheduledFrame.current) cancelSafeAnimationFrame(scheduledFrame.current)
      scheduledFrame.current = null
    },
    [coordinator, enabled, virtualizer]
  )

  useLayoutEffect(() => {
    if (!enabled) return
    virtualizer.measureElement(null)
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-message-row][data-index]') ?? []
    )
    const changed = rows.filter(
      row =>
        virtualizer.elementsCache.get(virtualizer.options.getItemKey(Number(row.dataset.index))) !==
        row
    )
    if (changed.length === 0) return
    const list = listRef.current
    if (!list || initializedList.current === list) {
      measureRows(changed)
      return
    }
    initializedList.current = list
    // Cached rows already have geometry for this layout. Give their Markdown
    // time to mount before replacing those measurements with the current DOM.
    const unmeasured: HTMLElement[] = []
    const cached: HTMLElement[] = []
    for (const row of changed) {
      const key = virtualizer.options.getItemKey(Number(row.dataset.index))
      const batch = virtualizer.itemSizeCache.has(key) ? cached : unmeasured
      batch.push(row)
    }
    if (cached.length > 0) measureRows(cached)
    // Measure uncached rows in their first commit. Any newly exposed range
    // follows the normal batched path to avoid recursive React updates.
    if (unmeasured.length > 0)
      measureAttachedRows(unmeasured, list, listRef, virtualizer, coordinator)
  })
  const measureRow = useCallback((row: HTMLElement) => measureRows([row]), [measureRows])
  return { measureRow, measureRows }
}

interface PendingRowWrite {
  index: number
  key: ReturnType<ConversationVirtualizer['options']['getItemKey']>
  size: number
}

function measureAttachedRows(
  rows: HTMLElement[],
  list: HTMLDivElement,
  listRef: RefObject<HTMLDivElement | null>,
  virtualizer: ConversationVirtualizer,
  coordinator: ConversationMeasurements
) {
  const { layoutVersion } = coordinator
  // Read layout once for the batch before updating any virtual positions.
  rows.forEach(row => initialBounds.set(row, row.getBoundingClientRect()))
  try {
    // While idle, TanStack measures synchronously and consumes the cached bounds.
    // During scrolling it only registers its observer, leaving the bounds intact.
    for (const row of rows) {
      const index = Number(row.dataset.index)
      const previousSize = cachedRowSize(virtualizer, index)
      virtualizer.measureElement(row)
      if (!initialBounds.has(row) && previousSize !== cachedRowSize(virtualizer, index))
        coordinator.progress++
    }
    // Phase 1: during native scrolling, TanStack only registered the observer.
    // Measure and certify every remaining live row before any resizeItem call
    // can synchronously commit and unmount later rows in this batch.
    const pendingWrites: PendingRowWrite[] = []
    for (const row of rows) {
      if (!initialBounds.has(row)) continue
      if (!row.isConnected || !list.contains(row)) continue
      const index = Number(row.dataset.index)
      if (!Number.isInteger(index) || index < 0 || index >= virtualizer.options.count) continue
      const key = virtualizer.options.getItemKey(index)
      const size = virtualizer.options.measureElement(row, undefined, virtualizer)
      pendingWrites.push({ index, key, size })
    }
    // Phase 2: write collected heights back to the virtualizer. Do not require
    // list.contains(row): an earlier resizeItem may shift the visible range
    // synchronously while the measured height for this key remains valid.
    for (const { index, key, size } of pendingWrites) {
      if (
        listRef.current !== list ||
        !list.isConnected ||
        !virtualizer.options.enabled ||
        coordinator.layoutVersion !== layoutVersion
      )
        break
      if (index < 0 || index >= virtualizer.options.count) continue
      if (virtualizer.options.getItemKey(index) !== key) continue
      const previousSize =
        virtualizer.itemSizeCache.get(key) ?? virtualizer.measurementsCache[index]?.size
      virtualizer.resizeItem(index, size)
      if (previousSize !== size) coordinator.progress++
    }
  } finally {
    rows.forEach(row => initialBounds.delete(row))
  }
}

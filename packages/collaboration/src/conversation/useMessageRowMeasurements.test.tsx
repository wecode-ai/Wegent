// @vitest-environment jsdom
import { act, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { resizeObserverEntry } from '../test/resizeObserverEntry'
import { ConversationMeasurements } from './conversationMeasurements'
import {
  useConversationVirtualizer,
  type ConversationVirtualizer,
} from './useConversationVirtualizer'
import { useMessageRowMeasure, useMessageRowMeasurements } from './useMessageRowMeasurements'
import {
  CONVERSATION_SCROLL_WRITE_SOURCE,
  recordConversationScrollWrite,
} from './conversationScrollWrite'
import {
  getConversationDiagnosticsSnapshot,
  resetConversationDiagnosticsForTest,
  startConversationDiagnosticCapture,
} from './conversationDiagnostics'

const rowSelector = '[data-message-row]'
const rowHeight = 10
const viewportHeight = 2000

function Conversation({
  cachedSize,
  onFirstLayout,
  onBatchLayout,
  onRepeatLayout,
  onBeforeYield,
}: {
  cachedSize?: number
  onRepeatLayout?: () => void
  onBeforeYield?: () => void
  onFirstLayout: (size?: number) => void
  onBatchLayout: (
    rowCount: number,
    measured: boolean,
    sizeAfterStaleEntry: number,
    sameWidthObservedSize: number,
    certifiedSize: number
  ) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const scrollElementRef = useRef<HTMLDivElement>(null)
  const certifiedSize = useRef(0)
  const measureElement = useMessageRowMeasure(
    undefined,
    (_row, _width, size) => {
      certifiedSize.current = size
    },
    640
  )
  const [coordinator] = useState(() => new ConversationMeasurements())
  const { virtualizer } = useConversationVirtualizer({
    measurementCoordinator: coordinator,
    count: 300,
    estimateSize: () => 4000,
    initialMeasurementsCache: cachedSize
      ? [
          {
            index: 0,
            key: 0,
            start: 0,
            end: cachedSize,
            size: cachedSize,
            lane: 0,
          },
        ]
      : [],
    enabled: true,
    overscan: 2,
    listRef,
    measureElement,
    scrollElementRef,
    initialDistanceFromBottomPx: 2_000_000,
  })
  const rows = virtualizer.getVirtualItems()
  const { measureRows } = useMessageRowMeasurements(listRef, virtualizer, true, coordinator)
  const requestedBatch = useRef(false)
  useLayoutEffect(() => {
    const first = rows[0]
    if (first) onFirstLayout(virtualizer.itemSizeCache.get(first.key))
  }, [onFirstLayout, virtualizer, rows])
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || !rows.length || requestedBatch.current) return
    requestedBatch.current = true
    const attached = () => Array.from(list.querySelectorAll<HTMLElement>(rowSelector))
    measureRows(
      attached(),
      () => {
        const measuredRows = attached()
        // A queued native observation from a different width may arrive after
        // the resize batch. It must resolve to the current DOM height.
        const sizeAfterStaleEntry = virtualizer.options.measureElement(
          measuredRows[0],
          resizeObserverEntry(measuredRows[0], 320, 4000),
          virtualizer
        )
        // A delayed entry can have the current width but the height of a
        // placeholder that has already been replaced by rendered content.
        const sameWidthObservedSize = virtualizer.options.measureElement(
          measuredRows[0],
          resizeObserverEntry(measuredRows[0], 640, 4000),
          virtualizer
        )
        onBatchLayout(
          measuredRows.length,
          measuredRows.every(
            row => virtualizer.itemSizeCache.get(Number(row.dataset.index)) === rowHeight
          ),
          sizeAfterStaleEntry,
          sameWidthObservedSize,
          certifiedSize.current
        )
      },
      onBeforeYield
    )
  }, [measureRows, onBatchLayout, onBeforeYield, rows, virtualizer])
  return (
    <div ref={scrollElementRef} data-viewport>
      <div ref={listRef}>
        {rows.map(row => (
          <div key={row.key} data-index={row.index} data-message-row />
        ))}
      </div>
      {onRepeatLayout && (
        <button
          type="button"
          onClick={() =>
            measureRows(
              Array.from(listRef.current!.querySelectorAll<HTMLElement>(rowSelector)),
              onRepeatLayout
            )
          }
        >
          Measure again
        </button>
      )}
    </div>
  )
}

test.each([
  { cachedSize: undefined, firstSize: rowHeight, repeatAfterMs: 50 },
  { cachedSize: 4000, firstSize: 4000 },
])(
  'restores row geometry before converging ($cachedSize cached)',
  async ({ cachedSize, firstSize, repeatAfterMs }) => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.hasAttribute('data-viewport') ? viewportHeight : 0
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.clientHeight
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return new DOMRect(0, 0, 640, this.matches(rowSelector) ? rowHeight : this.clientHeight)
    })
    try {
      const clock = repeatAfterMs && vi.spyOn(performance, 'now').mockReturnValue(100)
      if (cachedSize) {
        let now = 0
        vi.spyOn(performance, 'now').mockImplementation(() => (now += 10))
      }
      const onRepeatLayout = repeatAfterMs ? vi.fn() : undefined
      const onFirstLayout = vi.fn()
      const onBatchLayout = vi.fn()
      const onBeforeYield = vi.fn(() => {
        expect(onBatchLayout).not.toHaveBeenCalled()
      })
      await act(async () =>
        root.render(
          <Conversation
            cachedSize={cachedSize}
            onFirstLayout={onFirstLayout}
            onBatchLayout={onBatchLayout}
            onRepeatLayout={onRepeatLayout}
            onBeforeYield={onBeforeYield}
          />
        )
      )
      expect(onFirstLayout.mock.calls[0]).toEqual([firstSize])
      for (let frame = 0; frame < 100 && onBatchLayout.mock.calls.length === 0; frame++) {
        await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
      }
      expect(container.querySelectorAll(rowSelector)).toHaveLength(viewportHeight / rowHeight + 2)
      expect(onBatchLayout).toHaveBeenCalledExactlyOnceWith(
        viewportHeight / rowHeight + 2,
        true,
        rowHeight,
        rowHeight,
        rowHeight
      )
      if (cachedSize) expect(onBeforeYield).toHaveBeenCalled()
      else expect(onBeforeYield).not.toHaveBeenCalled()

      if (repeatAfterMs && clock && onRepeatLayout) {
        clock.mockReturnValue(100 + repeatAfterMs)
        // Keep any requested frame pending so only microtasks can complete this batch.
        vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
        await act(async () => {
          container.querySelector('button')!.click()
        })
        expect(onRepeatLayout).toHaveBeenCalledOnce()
      }
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  }
)

function restore(viewport: HTMLElement, offset: number) {
  recordConversationScrollWrite(
    viewport,
    CONVERSATION_SCROLL_WRITE_SOURCE.layoutAnchor,
    offset,
    () => {
      viewport.scrollTop = offset
    }
  )
}

async function mountScrollingList(restoreAnchor = false) {
  const height = restoreAnchor ? 84 : 100
  const gap = restoreAnchor ? 16 : 0
  const paddingStart = restoreAnchor ? 32 : 0
  const paddingEnd = restoreAnchor ? 8 : 0
  const viewportHeight = restoreAnchor ? 320 : 300
  const scrollHeight = 4000 + paddingStart + paddingEnd - gap
  const initialOffset = restoreAnchor ? 1200 : 200
  const getItemKey = (index: number) => 'msg-' + index
  const cache = Array.from({ length: 40 }, (_, index) => {
    const start = paddingStart + index * 100
    return { index, key: getItemKey(index), start, end: start + height, size: height, lane: 0 }
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const rowHeights = new Map<number, number>(
    restoreAnchor
      ? [
          [8, 334],
          [13, 99],
        ]
      : []
  )
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.hasAttribute('data-viewport') ? viewportHeight : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.clientHeight
  })
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.hasAttribute('data-viewport') ? scrollHeight : 0
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.matches(rowSelector)) {
      const index = Number(this.dataset.index)
      return new DOMRect(0, paddingStart + index * 100, 640, rowHeights.get(index) ?? height)
    }
    return new DOMRect(0, 0, 640, viewportHeight)
  })

  const recordedByIndex = new Map<number, number>()
  const coordinator = new ConversationMeasurements()
  let virtualizerRef!: ConversationVirtualizer
  let measureRowsRef!: (rows: HTMLElement[], onComplete?: () => void) => void
  let listNode!: HTMLDivElement
  let viewportNode!: HTMLDivElement

  const onMeasured = vi.fn((_index: number) => {})
  let firstRow8: HTMLElement | null = null
  let offsetBeforeMeasurement: number | null = null
  let measuredOnFirstMount = false
  function ScrollingList() {
    const listRef = useRef<HTMLDivElement>(null)
    const scrollElementRef = useRef<HTMLDivElement>(null)
    const measureElement = useMessageRowMeasure(
      undefined,
      (row, _width, size) => {
        const index = Number(row.dataset.index)
        recordedByIndex.set(index, size)
        if (index === 8 && row === firstRow8 && row.isConnected) measuredOnFirstMount = true
        onMeasured(index)
      },
      640
    )
    const { virtualizer } = useConversationVirtualizer({
      count: cache.length,
      estimateSize: () => height,
      getItemKey,
      initialMeasurementsCache: cache,
      paddingStart,
      paddingEnd,
      gap,
      enabled: true,
      overscan: 2,
      listRef,
      measureElement,
      scrollElementRef,
      initialDistanceFromBottomPx: scrollHeight - viewportHeight - initialOffset,
      measurementCoordinator: coordinator,
    })
    const rows = virtualizer.getVirtualItems()
    useLayoutEffect(() => {
      const viewport = scrollElementRef.current
      if (!restoreAnchor || !viewport || viewport.scrollTop !== 950 || firstRow8) return
      firstRow8 = listRef.current?.querySelector<HTMLElement>('[data-index="8"]') ?? null
      // The anchor correction is queued before the new row's measurement microtask.
      if (!firstRow8) return
      restore(viewport, 1200)
      // React act can defer unmounting a row even after it has left the virtual range.
      queueMicrotask(() => {
        offsetBeforeMeasurement = virtualizer.scrollOffset
      })
    })
    const { measureRows } = useMessageRowMeasurements(
      listRef,
      virtualizer,
      true,
      coordinator,
      () => restoreAnchor
    )
    useLayoutEffect(() => {
      virtualizerRef = virtualizer
      measureRowsRef = measureRows
      if (listRef.current) listNode = listRef.current
      if (scrollElementRef.current) {
        viewportNode = scrollElementRef.current
        viewportNode.scrollTo = options => {
          if (typeof options === 'object' && options.top !== undefined)
            viewportNode.scrollTop = options.top
        }
      }
    })
    return (
      <div ref={scrollElementRef} data-viewport>
        <div ref={listRef}>
          {rows.map(row => (
            <div key={row.key} data-index={row.index} data-message-row />
          ))}
        </div>
      </div>
    )
  }

  onTestFinished(async () => {
    await act(async () => root.unmount())
    container.remove()
    resetConversationDiagnosticsForTest()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  await act(async () => root.render(<ScrollingList />))
  const scroll = (offset: number) =>
    act(async () => {
      viewportNode.scrollTop = offset
      viewportNode.dispatchEvent(new Event('scroll'))
    })
  const row = (index: number) =>
    listNode.querySelector<HTMLElement>('[data-index="' + index + '"]')!
  return {
    scroll,
    row,
    rowHeights,
    recordedByIndex,
    coordinator,
    onMeasured,
    viewport: viewportNode,
    measureRows: measureRowsRef,
    virtualizer: virtualizerRef,
    measuredOnFirstMount: () => measuredOnFirstMount,
    offsetBeforeMeasurement: () => offsetBeforeMeasurement,
  }
}

test('measures the first mount of row 8 before restoring the reader from 950 to 1200', async () => {
  const list = await mountScrollingList(true)
  expect(list.viewport.scrollTop).toBe(1200)
  expect(list.row(8)).toBeNull()
  await list.scroll(950)
  expect(list.offsetBeforeMeasurement()).toBe(950)
  expect(list.measuredOnFirstMount()).toBe(true)
  expect(list.recordedByIndex.get(8)).toBe(334)
  expect(list.virtualizer.itemSizeCache.get('msg-8')).toBe(334)
  expect(list.viewport.scrollTop).toBe(1200)
  expect(list.virtualizer.scrollOffset).toBe(1200)
})

test('certifies both rows before compensation moves the later row out of range', async () => {
  const { scroll, row, rowHeights, viewport, measureRows, virtualizer, recordedByIndex } =
    await mountScrollingList()
  await scroll(950)
  const rows = [row(7), row(8)]
  rowHeights.set(7, 120)
  rowHeights.set(8, 120)
  await act(async () => {
    // The native scroll event is still in flight when row measurement starts.
    viewport.scrollTop = 1200
    measureRows(rows)
  })
  expect(viewport.scrollTop).toBe(1240)
  for (const index of [7, 8]) {
    expect(virtualizer.itemSizeCache.get('msg-' + index)).toBe(120)
    expect(recordedByIndex.get(index)).toBe(120)
  }
})

test('discards scrolling measurements if layout changes before write-back', async () => {
  const { scroll, row, rowHeights, measureRows, virtualizer, coordinator, onMeasured } =
    await mountScrollingList()
  await scroll(950)
  const before = coordinator.layoutVersion
  rowHeights.set(7, 160)
  onMeasured.mockImplementationOnce(() => coordinator.advanceLayoutVersion())
  await act(async () => measureRows([row(7)]))
  expect(coordinator.layoutVersion).toBeGreaterThan(before)
  expect(virtualizer.itemSizeCache.get('msg-7')).toBe(100)
})

test('waits for a new batch opened by the resize completion before publishing an offset', async () => {
  resetConversationDiagnosticsForTest()
  startConversationDiagnosticCapture()
  const { viewport, virtualizer, measureRows } = await mountScrollingList()
  const initialOffset = virtualizer.scrollOffset
  const completionOffsets: (number | null)[] = []
  await act(async () => {
    restore(viewport, 1500)
    // Empty batches isolate the final drain from synchronous row measurement.
    measureRows([], () => {
      completionOffsets.push(virtualizer.scrollOffset)
      measureRows([], () => completionOffsets.push(virtualizer.scrollOffset))
    })
  })
  expect(initialOffset).not.toBe(1500)
  expect(completionOffsets).toEqual([initialOffset, initialOffset])
  expect(virtualizer.scrollOffset).toBe(1500)
  const events = getConversationDiagnosticsSnapshot()?.events.map(event => event.name)
  expect(events).toContain('virtual-measurement-batch')
  expect(events).toContain('virtual-scroll-deferred')
})

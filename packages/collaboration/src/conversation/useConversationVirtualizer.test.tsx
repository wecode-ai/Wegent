// @vitest-environment jsdom
import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  CONVERSATION_SCROLL_WRITE_SOURCE,
  notifyConversationScrollIntentReset,
  recordConversationScrollWrite,
  SCROLLBAR_DRAG_POSITION_EVENT,
} from './conversationScrollWrite'
import {
  getConversationDiagnosticsSnapshot,
  resetConversationDiagnosticsForTest,
  startConversationDiagnosticCapture,
} from './conversationDiagnostics'
import { scrollToContentPosition, scrollToControllerBottom } from './conversationViewportScroll'
import { resizeObserverEntry } from '../test/resizeObserverEntry'
import { ConversationMeasurements } from './conversationMeasurements'
import {
  useConversationVirtualizer,
  type ConversationVirtualizer,
} from './useConversationVirtualizer'

function newBatch() {
  return {
    rows: new Set<HTMLElement>(),
    completions: new Set<() => void>(),
    beforeYield: new Set<() => void>(),
  }
}

it('keeps the visible anchor and scroll state in sync with native and programmatic scrolling', async () => {
  const observers = new Map<Element, ResizeObserverCallback>()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback)
      }
      unobserve(element: Element) {
        observers.delete(element)
      }
      disconnect() {}
    }
  )
  const viewport = document.createElement('div')
  const list = document.createElement('div')
  const row = document.createElement('div')
  const mount = document.createElement('div')
  viewport.append(list)
  list.append(row)
  row.dataset.index = '0'
  Object.defineProperty(row, 'offsetHeight', { value: 80 })
  document.body.append(viewport, mount)
  for (const [key, value] of Object.entries({
    clientHeight: 300,
    offsetHeight: 300,
    clientWidth: 400,
    offsetWidth: 400,
    scrollHeight: 6000,
  }))
    Object.defineProperty(viewport, key, { configurable: true, value })
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300)
  list.getBoundingClientRect = () => new DOMRect(0, -viewport.scrollTop, 400, 6000)
  row.getBoundingClientRect = () => new DOMRect(0, -viewport.scrollTop, 400, 80)
  viewport.scrollTo = options => {
    if (typeof options === 'object' && options.top !== undefined) viewport.scrollTop = options.top
  }
  const coordinator = new ConversationMeasurements()
  let current!: ConversationVirtualizer
  function Harness({ restoreAnchor = false }: { restoreAnchor?: boolean }) {
    const { virtualizer } = useConversationVirtualizer({
      measurementCoordinator: coordinator,
      count: 100,
      estimateSize: () => 60,
      enabled: true,
      listRef: { current: list },
      scrollElementRef: { current: viewport },
      initialDistanceFromBottomPx: 5700,
    })
    useLayoutEffect(() => {
      current = virtualizer
    }, [virtualizer])
    useLayoutEffect(() => {
      if (!restoreAnchor) return
      // A layout restoration first writes the saved distance and then corrects
      // to the visible anchor. Only the final offset survives the commit.
      scrollToContentPosition(viewport, 100, 'auto')
      scrollToContentPosition(viewport, 1400, 'auto')
    })
    return null
  }
  const root = createRoot(mount)
  try {
    await act(async () => root.render(<Harness />))
    await act(async () => {
      viewport.scrollTop = 1200
      const height = current.options.measureElement(row, undefined, current)
      expect(height).toBe(80)
      current.resizeItem(0, height)
    })
    expect(viewport.scrollTop).toBe(1220)

    await act(async () => current.measureElement(row))
    const onResize = observers.get(row)
    expect(onResize).toBeDefined()
    await act(async () => {
      viewport.scrollTop = 1250
      onResize!([resizeObserverEntry(row, 400, 100)], {} as ResizeObserver)
      expect(viewport.scrollTop).toBe(1250)
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
    })
    expect(viewport.scrollTop).toBe(1270)

    await act(async () => {
      current.scrollToOffset(1400)
      viewport.dispatchEvent(new Event('scroll'))
    })
    expect(current.scrollOffset).toBe(1400)
    expect(current.isScrolling).toBe(false)

    await act(async () => root.render(<Harness restoreAnchor />))
    expect(current.scrollOffset).toBe(1400)
    expect(viewport.scrollTop).toBe(1400)
    await act(async () => root.render(<Harness />))

    await act(async () => {
      scrollToContentPosition(viewport, 100, 'auto')
      scrollToContentPosition(viewport, 1430, 'auto')
    })
    expect(current.scrollOffset).toBe(1430)
    expect(current.isScrolling).toBe(false)

    await act(async () => {
      viewport.scrollTop = 1450
      viewport.dispatchEvent(new Event('scroll'))
    })
    expect(current.scrollOffset).toBe(1450)
    expect(current.isScrolling).toBe(true)
  } finally {
    await act(async () => root.unmount())
    viewport.remove()
    mount.remove()
    vi.unstubAllGlobals()
  }
})

async function mountList() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    frames.delete(id)
  })
  const viewport = document.createElement('div')
  const list = viewport.appendChild(document.createElement('div'))
  const row = list.appendChild(document.createElement('div'))
  const mount = document.createElement('div')
  document.body.append(viewport, mount)
  for (const [key, value] of Object.entries({
    clientHeight: 320,
    offsetHeight: 320,
    clientWidth: 400,
    offsetWidth: 400,
    scrollHeight: 4000,
  }))
    Object.defineProperty(viewport, key, { value })
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 320)
  list.getBoundingClientRect = () => new DOMRect(0, -viewport.scrollTop, 400, 4000)
  Object.defineProperty(row, 'offsetHeight', { value: 120 })
  viewport.scrollTo = options => {
    if (typeof options === 'object' && options.top !== undefined && options.behavior !== 'smooth')
      viewport.scrollTop = options.top
  }

  const coordinator = new ConversationMeasurements()
  let current!: ConversationVirtualizer
  function Harness({ enabled }: { enabled: boolean }) {
    const { virtualizer } = useConversationVirtualizer({
      count: 40,
      estimateSize: () => 100,
      enabled,
      listRef: { current: list },
      scrollElementRef: { current: viewport },
      initialDistanceFromBottomPx: 3680,
      measurementCoordinator: coordinator,
    })
    useLayoutEffect(() => {
      current = virtualizer
    }, [virtualizer])
    return null
  }
  const root = createRoot(mount)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    viewport.remove()
    mount.remove()
    resetConversationDiagnosticsForTest()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const render = (enabled: boolean) => act(async () => root.render(<Harness enabled={enabled} />))
  const frame = () =>
    act(async () => {
      const batch = Array.from(frames.values())
      frames.clear()
      batch.forEach(callback => callback(performance.now()))
    })
  const anchor = (offset: number) =>
    act(async () => {
      recordConversationScrollWrite(
        viewport,
        CONVERSATION_SCROLL_WRITE_SOURCE.layoutAnchor,
        offset,
        () => {
          viewport.scrollTop = offset
        }
      )
    })
  const scroll = (offset: number, end = false) =>
    act(async () => {
      viewport.scrollTop = offset
      viewport.dispatchEvent(new Event('scroll'))
      if (end) viewport.dispatchEvent(new Event('scrollend'))
    })
  const drain = () =>
    act(async () => {
      coordinator.batch = null
      coordinator.onDrain?.()
    })

  await render(true)
  await frame()
  return { viewport, row, list, coordinator, current, frame, anchor, scroll, render, drain }
}

it.each([
  [1200, 950, 950],
  [950, 1200, 1220],
])(
  'compensates row 10 using live scrollTop when the cached offset is %i and the DOM is at %i',
  async (cached, live, expected) => {
    const { current, viewport, coordinator, row } = await mountList()
    row.dataset.index = '10'
    coordinator.batch = newBatch()
    await act(async () => current.scrollToOffset(cached))
    expect(current.scrollOffset).toBe(cached)
    await act(async () => {
      viewport.scrollTop = live
      const measured = current.options.measureElement(row, undefined, current)
      expect(measured).toBe(120)
      current.resizeItem(10, measured)
    })
    expect(viewport.scrollTop).toBe(expected)
  }
)

it('protects pending rows from native echoes and delivers scrollend at drain', async () => {
  const { coordinator, viewport, current, scroll, anchor, drain } = await mountList()
  await scroll(950)
  expect(current.isScrolling).toBe(true)
  coordinator.batch = newBatch()
  await anchor(1200)
  await scroll(1200.25, true)
  expect(current.scrollOffset).toBe(950)
  expect(current.isScrolling).toBe(true)
  await drain()
  expect(current.scrollOffset).toBe(1200.25)
  expect(current.isScrolling).toBe(false)

  await scroll(1300)
  expect(current.isScrolling).toBe(true)
  await act(async () => {
    viewport.dispatchEvent(new Event('scrollend'))
  })
  expect(current.scrollOffset).toBe(1300)
  expect(current.isScrolling).toBe(false)
})

it('uses the newest size when a resize arrives ahead of the next measurement frame', async () => {
  const { current, row, list, coordinator } = await mountList()
  row.dataset.index = '8'
  current.itemSizeCache.set(8, 120)
  expect(current.measurementsCache[8]?.size).toBe(100)
  coordinator.batch = newBatch()
  coordinator.batch.rows.add(list)
  const size = current.options.measureElement(row, resizeObserverEntry(row, 400, 150), current)
  expect(size).toBe(120)
  expect(coordinator.batch.rows.has(row)).toBe(true)
})

it.each(['bottom', 'smooth'])(
  'ends a deferred scroll when a %s jump produces no new event',
  async intent => {
    const { coordinator, viewport, current, scroll, anchor, drain } = await mountList()
    await scroll(950)
    coordinator.batch = newBatch()
    await anchor(3680)
    await act(async () => {
      viewport.dispatchEvent(new Event('scrollend'))
      if (intent === 'bottom') notifyConversationScrollIntentReset(viewport)
      else scrollToContentPosition(viewport, 3680, 'smooth')
    })
    await drain()
    expect(current.scrollOffset).toBe(3680)
    expect(current.isScrolling).toBe(false)
  }
)

it('yields on a repeated offset without progress and waits for the active batch in either order', async () => {
  const { coordinator, current, frame, anchor, drain } = await mountList()
  startConversationDiagnosticCapture()
  for (const drainFirst of [true, false]) {
    await frame()
    await anchor(950)
    expect(current.scrollOffset).toBe(950)
    await anchor(1200)
    expect(current.scrollOffset).toBe(1200)
    await anchor(950)
    expect(current.scrollOffset).toBe(1200)
    coordinator.batch = newBatch()
    if (drainFirst) await drain()
    else await frame()
    expect(current.scrollOffset).toBe(1200)
    if (drainFirst) await frame()
    else await drain()
    expect(current.scrollOffset).toBe(950)
    await anchor(1100)
  }
  expect(
    getConversationDiagnosticsSnapshot()?.events.some(
      event => event.name === 'virtual-scroll-yield' && event.details.yieldReason === 1
    )
  ).toBe(true)
})

it('allows resize progress but caps distinct layout corrections across batches in a frame', async () => {
  const { coordinator, current, frame, anchor, drain, row } = await mountList()
  await anchor(950)
  await anchor(1200)
  row.dataset.index = '20'
  await act(async () => {
    const size = current.options.measureElement(row, resizeObserverEntry(row, 400, 150), current)
    current.resizeItem(20, size)
  })
  await anchor(950)
  expect(current.scrollOffset).toBe(950)
  for (const offset of [1100, 1150, 1200, 1250, 1300]) {
    coordinator.batch = newBatch()
    await anchor(offset)
    await drain()
  }
  expect(current.scrollOffset).toBe(1200)
  await frame()
  expect(current.scrollOffset).toBe(1300)
})

it('lets user input, smooth follow and explicit jumps supersede pending layout writes', async () => {
  const { coordinator, viewport, current, scroll, anchor, drain } = await mountList()
  await anchor(950)
  coordinator.batch = newBatch()
  await anchor(1100)
  expect(current.scrollOffset).toBe(950)
  notifyConversationScrollIntentReset(viewport)
  await scroll(1100)
  expect(current.scrollOffset).toBe(1100)
  expect(current.isScrolling).toBe(true)
  await act(async () => {
    viewport.dispatchEvent(new Event('scrollend'))
  })
  expect(current.isScrolling).toBe(false)

  await anchor(1400)
  expect(current.scrollOffset).toBe(1100)
  scrollToControllerBottom(viewport, 2000, 'smooth')
  await scroll(1600)
  expect(current.scrollOffset).toBe(1600)
  expect(current.isScrolling).toBe(true)
  await scroll(2000, true)
  expect(current.scrollOffset).toBe(2000)
  expect(current.isScrolling).toBe(false)
  await anchor(1600)
  await act(async () => scrollToContentPosition(viewport, 1800, 'auto'))
  expect(current.scrollOffset).toBe(1800)
  await drain()
  expect(current.scrollOffset).toBe(1800)
})

it('resets a yielded frame on native input, drag and repeated enabled changes', async () => {
  const { viewport, current, scroll, anchor, render, frame } = await mountList()
  await anchor(950)
  await anchor(1200)
  await anchor(950)
  await scroll(1100, true)
  await frame()
  await anchor(950)
  expect(current.scrollOffset).toBe(950)
  await act(async () => {
    viewport.scrollTop = 1800
    viewport.dispatchEvent(new Event(SCROLLBAR_DRAG_POSITION_EVENT))
  })
  expect(current.scrollOffset).toBe(1800)
  for (const enabled of [false, true, false, true]) await render(enabled)
  await act(async () => scrollToContentPosition(viewport, 1500, 'auto'))
  expect(current.scrollOffset).toBe(1500)
})

it('re-reads the settled offset if a layout resize begins before publication', async () => {
  const { viewport, current } = await mountList()
  await act(async () => {
    scrollToContentPosition(viewport, 1200, 'auto')
    viewport.dataset.layoutResizing = 'true'
  })
  expect(current.scrollOffset).not.toBe(1200)
  await act(async () => {
    viewport.scrollTop = 1350
    delete viewport.dataset.layoutResizing
  })
  expect(current.scrollOffset).toBe(1350)
})

it.each([
  ['commit', 1150],
  ['drain', 1150],
  ['drain', 1200.375],
] as const)('lets native movement overtake an offset at %s (%f)', async (at, offset) => {
  const { current, viewport, coordinator, anchor, drain } = await mountList()
  if (at === 'drain') {
    coordinator.batch = newBatch()
    await anchor(1200)
    await act(async () => {
      notifyConversationScrollIntentReset(viewport)
      viewport.scrollTop = offset
    })
    await drain()
  } else {
    await act(async () => {
      scrollToContentPosition(viewport, 1200, 'auto')
      viewport.scrollTop = offset
    })
  }
  await act(async () => {
    viewport.dispatchEvent(new Event('scroll'))
  })
  expect(current.scrollOffset).toBe(offset)
  expect(current.isScrolling).toBe(true)
})

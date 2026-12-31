// @vitest-environment jsdom
import { act, useRef } from 'react'
import { setupTestRoot } from './test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  createBodyFlagRef,
  readElementSizeRect,
  useElementGeometry,
  useElementTypography,
  useElementWidth,
  type GeometrySnapshot,
} from './dom-events'

let left = 10
let observers: {
  callback: ResizeObserverCallback
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}[]
function Probe({ enabled = true, replace = false, label = '', sizeOnly = false }) {
  const ref = useRef<HTMLDivElement>(null)
  const geometry = useElementGeometry([ref], enabled, sizeOnly ? readElementSizeRect : undefined)
  return (
    <>
      <div key={String(replace)} ref={ref} data-anchor={replace ? 'next' : 'first'}>
        {label}
      </div>
      <output>{JSON.stringify(geometry)}</output>
    </>
  )
}
function snapshot(): GeometrySnapshot | null {
  return JSON.parse(view.container.querySelector('output')!.textContent!)
}
const notify = (index = observers.length - 1) =>
  act(() => observers[index].callback([], observers[index] as unknown as ResizeObserver))
beforeEach(() => {
  left = 10
  observers = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      disconnect = vi.fn()
      constructor(readonly callback: ResizeObserverCallback) {
        observers.push(this)
      }
    }
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    return new DOMRect(left + (this.dataset.anchor === 'next' ? 30 : 0), 20, 80, 40)
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const view = setupTestRoot('sync')

test('measures attached refs before display and retains native subscriptions across rerenders', () => {
  view.renderSync(<Probe />)
  expect(snapshot()?.elements[0]).toMatchObject({
    left: 10,
    right: 90,
    top: 20,
    bottom: 60,
    width: 80,
    height: 40,
    scrollHeight: 0,
  })
  expect(observers).toHaveLength(1)
  view.renderSync(<Probe label="changed content" />)
  expect(observers).toHaveLength(1)
  expect(observers[0].observe).toHaveBeenCalledExactlyOnceWith(
    view.container.querySelector('[data-anchor]')
  )
})

test('retains the body flag until every overlapping surface unmounts', () => {
  const ref = createBodyFlagRef('data-test-overlay')
  view.renderSync([<div key="first" ref={ref} />, <div key="second" ref={ref} />])
  expect(document.body.hasAttribute('data-test-overlay')).toBe(true)
  view.renderSync([<div key="second" ref={ref} />])
  expect(document.body.hasAttribute('data-test-overlay')).toBe(true)
  view.renderSync(null)
  expect(document.body.hasAttribute('data-test-overlay')).toBe(false)
})

test('updates from observed geometry changes and captured descendant scrolls', () => {
  view.renderSync(<Probe />)
  left = 30
  notify()
  expect(snapshot()?.elements[0]?.left).toBe(30)
  left = 50
  act(() =>
    view.container.querySelector('[data-anchor]')!.dispatchEvent(new Event('scroll', { bubbles: false }))
  )
  expect(snapshot()?.elements[0]?.left).toBe(50)
})

test('size-only geometry ignores visual translation and still publishes size changes', () => {
  view.renderSync(<Probe sizeOnly />)
  const initial = snapshot()
  left = 150
  notify()
  expect(snapshot()).toEqual(initial)
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
    new DOMRect(150, 20, 120, 40)
  )
  notify()
  expect(snapshot()?.elements[0]).toMatchObject({
    left: 0,
    top: 0,
    width: 120,
    height: 40,
  })
})

test.each([false, true])('tracks border width only (ignoreZero=%s)', ignoreZero => {
  function WidthProbe() {
    const [width, attach] = useElementWidth<HTMLDivElement>(true, { ignoreZero })
    return (
      <div ref={attach}>
        <span>{width}</span>
      </div>
    )
  }
  view.renderSync(<WidthProbe />)
  const child = view.container.querySelector('span')!
  expect(child.textContent).toBe('80')
  const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect)
  measure.mockClear()
  act(() => child.dispatchEvent(new Event('scroll')))
  expect(measure).not.toHaveBeenCalled()
  const resize = (inlineSize: number) =>
    act(() =>
      observers[0].callback(
        [{ borderBoxSize: [{ inlineSize }] }] as ResizeObserverEntry[],
        observers[0] as unknown as ResizeObserver
      )
    )
  resize(0)
  expect(child.textContent).toBe(ignoreZero ? '80' : '0')
  resize(120)
  expect(child.textContent).toBe('120')
  view.renderSync(null)
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
})

test('rebinds a replacement element even when the RefObject remains unchanged', () => {
  view.renderSync(<Probe />)
  view.renderSync(<Probe replace />)
  expect(observers).toHaveLength(2)
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  expect(snapshot()?.elements[0]?.left).toBe(40)
  left = 100
  notify(0)
  expect(snapshot()?.elements[0]?.left).toBe(40)
  notify(1)
  expect(snapshot()?.elements[0]?.left).toBe(130)
})

test('coalesces repeated commits without synchronously flushing layout', () => {
  const frames = new Map<number, FrameRequestCallback>()
  let sequence = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++sequence, callback)
    return sequence
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    frames.delete(id)
  })
  const flush = () =>
    act(() => {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach(callback => callback(0))
    })
  view.renderSync(<Probe />)
  flush()
  const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect)
  measure.mockClear()
  left = 80
  for (const label of ['first', 'second', 'third']) {
    view.renderSync(<Probe label={label} />)
  }
  expect(measure).not.toHaveBeenCalled()
  expect(frames.size).toBe(1)
  flush()
  expect(measure).toHaveBeenCalledOnce()
  expect(snapshot()?.elements[0]?.left).toBe(80)
  view.renderSync(<Probe enabled={false} />)
  expect(frames.size).toBe(0)
})

test('disconnects when disabled and reads current geometry when reenabled', () => {
  view.renderSync(<Probe />)
  view.renderSync(<Probe enabled={false} />)
  expect(snapshot()).toBeNull()
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  left = 90
  notify(0)
  act(() => window.dispatchEvent(new Event('resize')))
  expect(snapshot()).toBeNull()
  view.renderSync(<Probe />)
  expect(snapshot()?.elements[0]?.left).toBe(90)
  expect(observers).toHaveLength(2)
})

test('supports native resize and scroll without ResizeObserver', () => {
  vi.stubGlobal('ResizeObserver', undefined)
  view.renderSync(<Probe />)
  left = 60
  act(() => window.dispatchEvent(new Event('resize')))
  expect(snapshot()?.elements[0]?.left).toBe(60)
  expect(observers).toHaveLength(0)
})

test('detaches native listeners when the owner unmounts', () => {
  const remove = vi.spyOn(window, 'removeEventListener')
  view.renderSync(<Probe />)
  view.renderSync(null)
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  expect(remove).toHaveBeenCalledWith('resize', expect.any(Function))
  expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function), true)
})

test('measures typography on layout changes without reading it on content-only commits', async () => {
  let width = 400
  const readWidth = vi
    .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
    .mockImplementation(() => width)
  const readStyle = vi.spyOn(window, 'getComputedStyle')
  function TypographyProbe({
    theme,
    text,
    layoutRevision,
  }: {
    theme: string
    text: string
    layoutRevision?: string
  }) {
    const ref = useRef<HTMLDivElement>(null)
    const typography = useElementTypography(ref, [], true, layoutRevision)
    return (
      <div className="collaboration-theme" data-theme={theme}>
        <div ref={ref}>{text}</div>
        <output>{typography?.contentWidth}</output>
      </div>
    )
  }

  view.renderSync(<TypographyProbe theme="light" text="partial" />)
  expect(view.container.querySelector('output')?.textContent).toBe('400')
  readWidth.mockClear()
  readStyle.mockClear()
  view.renderSync(<TypographyProbe theme="light" text="complete" />)
  expect(readWidth).not.toHaveBeenCalled()
  expect(readStyle).not.toHaveBeenCalled()

  const observer = observers[0]
  const element = view.container.querySelector('.collaboration-theme > div')!
  const observeWidth = (observedWidth: number, height: number) =>
    act(() =>
      observer.callback(
        [
          {
            target: element,
            contentRect: new DOMRect(0, 0, observedWidth, height),
          } as ResizeObserverEntry,
        ],
        observer as unknown as ResizeObserver
      )
    )
  observeWidth(400, 800)
  expect(readStyle).not.toHaveBeenCalled()
  observeWidth(320, 800)
  expect(view.container.querySelector('output')?.textContent).toBe('320')
  expect(readWidth).not.toHaveBeenCalled()
  readStyle.mockClear()
  width = 560
  view.renderSync(<TypographyProbe theme="light" text="complete" layoutRevision="split" />)
  // The committed layout publishes its real width without waiting for ResizeObserver.
  expect(view.container.querySelector('output')?.textContent).toBe('560')
  expect(readWidth).toHaveBeenCalledOnce()
  expect(readStyle).not.toHaveBeenCalled()
  readWidth.mockClear()
  observeWidth(560, 1200)
  expect(readWidth).not.toHaveBeenCalled()
  expect(readStyle).not.toHaveBeenCalled()
  await view.render(<TypographyProbe theme="dark" text="complete" layoutRevision="split" />)
  expect(readWidth).toHaveBeenCalledOnce()
  expect(readStyle).toHaveBeenCalled()
})

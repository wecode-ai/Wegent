// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  createBodyFlagRef,
  readElementSizeRect,
  useElementGeometry,
  useElementTypography,
  useElementWidth,
  type GeometrySnapshot,
} from './dom-events'

let root: Root
let container: HTMLDivElement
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
  return JSON.parse(container.querySelector('output')!.textContent!)
}
const notify = (index = observers.length - 1) =>
  act(() => observers[index].callback([], observers[index] as unknown as ResizeObserver))
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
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
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('measures attached refs before display and retains native subscriptions across rerenders', () => {
  act(() => root.render(<Probe />))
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
  act(() => root.render(<Probe label="changed content" />))
  expect(observers).toHaveLength(1)
  expect(observers[0].observe).toHaveBeenCalledExactlyOnceWith(
    container.querySelector('[data-anchor]')
  )
})

test('retains the body flag until every overlapping surface unmounts', () => {
  const ref = createBodyFlagRef('data-test-overlay')
  act(() => root.render([<div key="first" ref={ref} />, <div key="second" ref={ref} />]))
  expect(document.body.hasAttribute('data-test-overlay')).toBe(true)
  act(() => root.render([<div key="second" ref={ref} />]))
  expect(document.body.hasAttribute('data-test-overlay')).toBe(true)
  act(() => root.render(null))
  expect(document.body.hasAttribute('data-test-overlay')).toBe(false)
})

test('updates from observed geometry changes and captured descendant scrolls', () => {
  act(() => root.render(<Probe />))
  left = 30
  notify()
  expect(snapshot()?.elements[0]?.left).toBe(30)
  left = 50
  act(() =>
    container.querySelector('[data-anchor]')!.dispatchEvent(new Event('scroll', { bubbles: false }))
  )
  expect(snapshot()?.elements[0]?.left).toBe(50)
})

test('size-only geometry ignores visual translation and still publishes size changes', () => {
  act(() => root.render(<Probe sizeOnly />))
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
  act(() => root.render(<WidthProbe />))
  const child = container.querySelector('span')!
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
  act(() => root.render(null))
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
})

test('rebinds a replacement element even when the RefObject remains unchanged', () => {
  act(() => root.render(<Probe />))
  act(() => root.render(<Probe replace />))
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
  act(() => root.render(<Probe />))
  flush()
  const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect)
  measure.mockClear()
  left = 80
  for (const label of ['first', 'second', 'third']) {
    act(() => root.render(<Probe label={label} />))
  }
  expect(measure).not.toHaveBeenCalled()
  expect(frames.size).toBe(1)
  flush()
  expect(measure).toHaveBeenCalledOnce()
  expect(snapshot()?.elements[0]?.left).toBe(80)
  act(() => root.render(<Probe enabled={false} />))
  expect(frames.size).toBe(0)
})

test('disconnects when disabled and reads current geometry when reenabled', () => {
  act(() => root.render(<Probe />))
  act(() => root.render(<Probe enabled={false} />))
  expect(snapshot()).toBeNull()
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  left = 90
  notify(0)
  act(() => window.dispatchEvent(new Event('resize')))
  expect(snapshot()).toBeNull()
  act(() => root.render(<Probe />))
  expect(snapshot()?.elements[0]?.left).toBe(90)
  expect(observers).toHaveLength(2)
})

test('supports native resize and scroll without ResizeObserver', () => {
  vi.stubGlobal('ResizeObserver', undefined)
  act(() => root.render(<Probe />))
  left = 60
  act(() => window.dispatchEvent(new Event('resize')))
  expect(snapshot()?.elements[0]?.left).toBe(60)
  expect(observers).toHaveLength(0)
})

test('detaches native listeners when the owner unmounts', () => {
  const remove = vi.spyOn(window, 'removeEventListener')
  act(() => root.render(<Probe />))
  act(() => root.render(null))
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

  act(() => root.render(<TypographyProbe theme="light" text="partial" />))
  expect(container.querySelector('output')?.textContent).toBe('400')
  readWidth.mockClear()
  readStyle.mockClear()
  act(() => root.render(<TypographyProbe theme="light" text="complete" />))
  expect(readWidth).not.toHaveBeenCalled()
  expect(readStyle).not.toHaveBeenCalled()

  const observer = observers[0]
  const element = container.querySelector('.collaboration-theme > div')!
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
  expect(container.querySelector('output')?.textContent).toBe('320')
  expect(readWidth).not.toHaveBeenCalled()
  readStyle.mockClear()
  width = 560
  act(() => root.render(<TypographyProbe theme="light" text="complete" layoutRevision="split" />))
  // The committed layout publishes its real width without waiting for ResizeObserver.
  expect(container.querySelector('output')?.textContent).toBe('560')
  expect(readWidth).toHaveBeenCalledOnce()
  expect(readStyle).not.toHaveBeenCalled()
  readWidth.mockClear()
  observeWidth(560, 1200)
  expect(readWidth).not.toHaveBeenCalled()
  expect(readStyle).not.toHaveBeenCalled()
  await act(async () =>
    root.render(<TypographyProbe theme="dark" text="complete" layoutRevision="split" />)
  )
  expect(readWidth).toHaveBeenCalledOnce()
  expect(readStyle).toHaveBeenCalled()
})

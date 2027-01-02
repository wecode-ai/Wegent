// @vitest-environment jsdom
import { act, useLayoutEffect } from 'react'
import { setupTestRoot } from './test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useClock, useDeadlineExpired } from './clock'
import { useRequestUserInputDeadline } from './conversation/useRequestUserInputDeadline'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
})
afterEach(() => {
  vi.useRealTimers()
})

const view = setupTestRoot('sync')

function Clock({ active = true, until }: { active?: boolean; until?: number }) {
  return <span>{useClock(active, { until })}</span>
}

test('shares one timer, refreshes on focus and stops after the final consumer leaves', () => {
  view.renderSync(
    <>
      <Clock />
      <Clock />
    </>
  )
  expect(vi.getTimerCount()).toBe(1)
  act(() => vi.advanceTimersByTime(1000))
  expect(view.container.textContent).toBe('1100011000')
  act(() => {
    vi.setSystemTime(20_000)
    window.dispatchEvent(new Event('focus'))
  })
  expect(view.container.textContent).toBe('2000020000')
  view.renderSync(<Clock />)
  expect(vi.getTimerCount()).toBe(1)
  view.renderSync(null)
  expect(vi.getTimerCount()).toBe(0)
})

test('inactive consumers allocate no timer and receive current time when activated', () => {
  view.renderSync(<Clock active={false} />)
  expect(vi.getTimerCount()).toBe(0)
  act(() => {
    vi.setSystemTime(30_000)
    view.root.render(<Clock />)
  })
  expect(view.container.textContent).toBe('30000')
})

test('inactive clocks keep their rendered time through passive subscription', () => {
  const renders = vi.fn()
  function InactiveClock() {
    const now = useClock(false)
    renders(now)
    useLayoutEffect(() => {
      vi.setSystemTime(10_001)
    }, [])
    return <span>{now}</span>
  }
  view.renderSync(<InactiveClock />)
  expect(renders.mock.calls).toEqual([[10_000]])
  expect(vi.getTimerCount()).toBe(0)
})

test('deadline subscriptions stop ticking on expiration and reset when a new deadline arrives', () => {
  function Deadline({ deadline }: { deadline: number }) {
    const state = useRequestUserInputDeadline({
      expiresAtUnixMs: deadline,
    } as Parameters<typeof useRequestUserInputDeadline>[0])
    return <span>{state.expired ? 'expired' : state.remainingTime}</span>
  }
  view.renderSync(<Deadline deadline={12_000} />)
  expect(view.container.textContent).toBe('0:02')
  act(() => vi.advanceTimersByTime(2000))
  expect(view.container.textContent).toBe('expired')
  expect(vi.getTimerCount()).toBe(0)
  act(() => {
    vi.setSystemTime(50_000)
    view.root.render(<Deadline deadline={52_000} />)
  })
  expect(view.container.textContent).toBe('0:02')
  expect(vi.getTimerCount()).toBe(1)
})

test('minute consumers do not rerender for second ticks and share a single timer', () => {
  let minuteRenders = 0
  function Minute() {
    minuteRenders++
    return <span data-testid="minute">{useClock(true, { resolutionMs: 60_000 })}</span>
  }
  function Second() {
    return <span>{useClock(true)}</span>
  }
  view.renderSync(
    <>
      <Minute />
      <Second />
    </>
  )
  const initialRenders = minuteRenders
  expect(vi.getTimerCount()).toBe(1)
  act(() => vi.advanceTimersByTime(59_999))
  expect(minuteRenders).toBe(initialRenders)
  expect(view.queryByTestId('minute')?.textContent).toBe('10000')
  act(() => vi.advanceTimersByTime(1))
  expect(view.queryByTestId('minute')?.textContent).toBe('70000')
  view.renderSync(
    <>
      <Minute />
    </>
  )
  expect(vi.getTimerCount()).toBe(1)
  const afterSecondsLeave = minuteRenders
  act(() => vi.advanceTimersByTime(1000))
  expect(minuteRenders).toBe(afterSecondsLeave)
})

test('expiration readers wait for the exact deadline without intermediate renders', () => {
  const rendered = vi.fn()
  function Deadline({ value }: { value?: number }) {
    const expired = useDeadlineExpired(value)
    rendered(expired)
    return <span>{String(expired)}</span>
  }
  view.renderSync(<Deadline value={11_250} />)
  const initialRenders = rendered.mock.calls.length
  act(() => vi.advanceTimersByTime(1249))
  expect(rendered).toHaveBeenCalledTimes(initialRenders)
  expect(view.container.textContent).toBe('false')
  act(() => vi.advanceTimersByTime(1))
  expect(view.container.textContent).toBe('true')
  expect(vi.getTimerCount()).toBe(0)
  view.renderSync(<Deadline value={12_000} />)
  expect(view.container.textContent).toBe('false')
  view.renderSync(<Deadline />)
  expect(vi.getTimerCount()).toBe(0)
})

test('expiration readers recheck resumed clocks and detach on unmount', () => {
  function Deadline() {
    return <span>{String(useDeadlineExpired(20_000))}</span>
  }
  view.renderSync(<Deadline />)
  act(() => {
    vi.setSystemTime(30_000)
    window.dispatchEvent(new Event('focus'))
  })
  expect(view.container.textContent).toBe('true')
  expect(vi.getTimerCount()).toBe(0)
  view.renderSync(null)
  expect(vi.getTimerCount()).toBe(0)
})

test('captures the final time when deactivated between ticks without keeping a timer', () => {
  view.renderSync(<Clock />)
  act(() => vi.setSystemTime(10_550))
  view.renderSync(<Clock active={false} />)
  expect(view.container.textContent).toBe('10550')
  expect(vi.getTimerCount()).toBe(0)
  act(() => vi.setSystemTime(11_550))
  view.renderSync(<Clock active={false} />)
  expect(view.container.textContent).toBe('10550')
})

test('keeps different consumer periods exact even when the subscriptions start at different times', () => {
  function Phase() {
    return <span data-testid="phase">{useClock(true, { resolutionMs: 1200 })}</span>
  }
  function Clocks({ phase }: { phase: boolean }) {
    return (
      <>
        <Clock />
        {phase && <Phase />}
      </>
    )
  }
  view.renderSync(<Clocks phase={false} />)
  act(() => vi.advanceTimersByTime(100))
  view.renderSync(<Clocks phase />)
  expect(vi.getTimerCount()).toBe(1)
  act(() => vi.advanceTimersByTime(1199))
  expect(view.queryByTestId('phase')?.textContent).toBe('10100')
  act(() => vi.advanceTimersByTime(1))
  expect(view.queryByTestId('phase')?.textContent).toBe('11300')
  expect(view.container.querySelector('span')?.textContent).toBe('11000')
  act(() => vi.advanceTimersByTime(700))
  expect(view.container.querySelector('span')?.textContent).toBe('12000')
  expect(vi.getTimerCount()).toBe(1)
})

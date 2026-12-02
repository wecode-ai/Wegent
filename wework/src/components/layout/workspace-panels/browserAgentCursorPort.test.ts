import { afterEach, expect, test, vi } from 'vitest'
import {
  notifyEmbeddedBrowserAgentCursorArrived,
  type EmbeddedBrowserAgentCursorEvent,
} from '@/lib/embedded-browser'
import { createBrowserAgentCursorPort } from './browserAgentCursorPort'

vi.mock('@/lib/embedded-browser', () => ({
  notifyEmbeddedBrowserAgentCursorArrived: vi.fn(async () => undefined),
}))

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

test('acknowledges a delayed cursor move without waiting for a fresh animation', async () => {
  const now = 5_000
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const notifyArrival = vi.mocked(notifyEmbeddedBrowserAgentCursorArrived)
  const host = document.createElement('div')
  const cursor = document.createElement('div')
  cursor.append(document.createElement('div'))
  host.append(cursor)
  document.body.append(host)
  const port = createBrowserAgentCursorPort()
  const ownership = Symbol()
  const ownsView = () => ownership
  const event: EmbeddedBrowserAgentCursorEvent = {
    label: 'browser',
    visible: true,
    x: 10,
    y: 20,
    animateMovement: true,
    moveSequence: 1,
    createdAtUnixMs: now,
  }
  const releaseFirst = port.bind(cursor, event, event.label, 1, ownsView)
  await Promise.resolve()
  expect(notifyArrival).toHaveBeenLastCalledWith('browser', 1)
  releaseFirst?.()
  notifyArrival.mockClear()
  requestFrame.mockClear()

  const delayedMove = { ...event, x: 300, moveSequence: 2, createdAtUnixMs: now - 1_100 }
  const releaseDelayed = port.bind(cursor, delayedMove, event.label, 1, ownsView)
  expect(cursor.style.transform).toBe('translate3d(297px, 17px, 0)')
  await Promise.resolve()
  expect(notifyArrival).toHaveBeenCalledExactlyOnceWith('browser', 2)
  releaseDelayed?.()
  notifyArrival.mockClear()
  requestFrame.mockClear()

  const freshMove = { ...event, x: 500, moveSequence: 3 }
  const releaseFresh = port.bind(cursor, freshMove, event.label, 1, ownsView)
  await Promise.resolve()
  expect(notifyArrival).not.toHaveBeenCalled()
  expect(requestFrame).toHaveBeenCalledOnce()
  releaseFresh?.()
})

import { expect, test, vi } from 'vitest'
import { notifyEmbeddedBrowserAgentCursorArrived } from '@/lib/embedded-browser'
import { createBrowserAgentCursorPort } from './browserAgentCursorPort'

vi.mock('@/lib/embedded-browser', () => ({
  notifyEmbeddedBrowserAgentCursorArrived: vi.fn(async () => {}),
}))

test('renders and acknowledges a queued move whose motion has already elapsed', () => {
  const port = createBrowserAgentCursorPort()
  const owner = Symbol()
  const cursor = {
    label: 'workspace-browser',
    visible: true,
    animateMovement: true,
    moveSequence: 1,
    x: 0,
    y: 0,
    createdAtUnixMs: Date.now() - 1200,
  }
  const element = document.createElement('div')
  element.append(document.createElement('div'))
  document.body.append(element)
  const bind = (move: typeof cursor) => port.bind(element, move, cursor.label, 1, () => owner)
  bind(cursor)?.()
  const release = bind({ ...cursor, moveSequence: 2, x: 100 })
  try {
    expect(element.style.transform).toBe('translate3d(97px, -3px, 0)')
    expect(notifyEmbeddedBrowserAgentCursorArrived).toHaveBeenLastCalledWith(cursor.label, 2)
  } finally {
    element.remove()
    release?.()
  }
})

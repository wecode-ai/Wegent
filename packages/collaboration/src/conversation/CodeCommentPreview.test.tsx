// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot, queryByTestId } from '../test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { CodeCommentPreview } from './CodeCommentPreview'
import { CollaborationTheme } from '../theme'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const view = setupTestRoot('sync')
function pointer(element: Element, type: 'pointerenter' | 'pointerleave', clientX = 0) {
  act(() =>
    element.dispatchEvent(
      new PointerEvent(type, { pointerType: 'mouse', clientX, relatedTarget: document.body })
    )
  )
}
function preview() {
  return queryByTestId('comment-preview')
}

test('keeps the hover preview open across the trigger gap and cancels pending close on unmount', async () => {
  view.renderSync(
    <CollaborationTheme mode="light">
      <CodeCommentPreview comments={[]} testId="comment-preview">
        <button data-testid="comment-trigger">Comment</button>
      </CodeCommentPreview>
    </CollaborationTheme>
  )
  const trigger = view.queryByTestId('comment-trigger')!.parentElement!
  pointer(trigger, 'pointerenter')
  expect(preview()).not.toBeNull()
  pointer(trigger, 'pointerleave')
  act(() => vi.advanceTimersByTime(119))
  expect(preview()).not.toBeNull()
  pointer(preview()!, 'pointerenter')
  act(() => vi.advanceTimersByTime(120))
  expect(preview()).not.toBeNull()
  pointer(preview()!, 'pointerleave', 200)
  act(() => vi.advanceTimersByTime(120))
  expect(preview()).toBeNull()
  pointer(trigger, 'pointerenter')
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  const cancel = vi.spyOn(globalThis, 'clearTimeout')
  try {
    pointer(trigger, 'pointerleave', 200)
    const index = schedule.mock.calls.findIndex(([, timeout]) => timeout === 120)
    expect(index).toBeGreaterThanOrEqual(0)
    const timer = schedule.mock.results[index]?.value
    await view.render(null)
    expect(cancel.mock.calls.some(([cancelled]) => cancelled === timer)).toBe(true)
    expect(preview()).toBeNull()
  } finally {
    schedule.mockRestore()
    cancel.mockRestore()
  }
})

import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { useFocusedComment } from './useFocusedComment'

test('retains the located comment after the flash expires and releases it for a new request', () => {
  const viewport = document.createElement('div')
  viewport.style.overflowY = 'auto'
  viewport.innerHTML = '<div><article data-message-id="comment"></article></div>'
  const list = viewport.firstElementChild as HTMLDivElement
  const target = list.firstElementChild as HTMLElement
  document.body.append(viewport)
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 20, 800, 600))
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 500, 100))
  const ref = { current: list }
  const messages = [target]
  vi.useFakeTimers()
  const { result, rerender, unmount } = renderHook(
    ({ id, key }) => useFocusedComment(ref, messages, id, key),
    { initialProps: { id: 'comment' as string | null, key: 'first' } }
  )
  try {
    expect(result.current.locatedCommentId).toBeNull()
    act(() => vi.advanceTimersToNextFrame())
    expect(result.current).toEqual({ locatedCommentId: 'comment', flashedCommentId: 'comment' })

    act(() => vi.advanceTimersByTime(2000))
    expect(result.current).toEqual({ locatedCommentId: 'comment', flashedCommentId: null })

    rerender({ id: 'comment', key: 'second' })
    expect(result.current.locatedCommentId).toBeNull()
    act(() => vi.advanceTimersToNextFrame())
    expect(result.current.locatedCommentId).toBe('comment')

    rerender({ id: null, key: 'second' })
    rerender({ id: 'comment', key: 'second' })
    expect(result.current.locatedCommentId).toBeNull()
    act(() => vi.advanceTimersToNextFrame())
    expect(result.current.locatedCommentId).toBe('comment')
  } finally {
    unmount()
    vi.useRealTimers()
    viewport.remove()
  }
})

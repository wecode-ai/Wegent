// @vitest-environment jsdom

import { expect, test, vi } from 'vitest'
import { subscribeFrameMessages } from './frameMessages'

test('one window listener routes messages only to the owning frame', () => {
  const add = vi.spyOn(window, 'addEventListener')
  const remove = vi.spyOn(window, 'removeEventListener')
  const first = document.createElement('iframe')
  const second = document.createElement('iframe')
  document.body.append(first, second)
  const source = first.contentWindow!
  const other = second.contentWindow!
  const receive = vi.fn()
  const unrelated = vi.fn()
  const stop = subscribeFrameMessages(source, receive)
  const stopOther = subscribeFrameMessages(other, unrelated)
  try {
    expect(add.mock.calls.filter(([type]) => type === 'message')).toHaveLength(1)
    window.dispatchEvent(new MessageEvent('message', { source: window }))
    const event = new MessageEvent('message', { source, data: 'payload' })
    window.dispatchEvent(event)
    expect(receive.mock.calls).toEqual([[event]])
    expect(unrelated).not.toHaveBeenCalled()

    stop()
    window.dispatchEvent(event)
    expect(receive).toHaveBeenCalledTimes(1)
    expect(remove.mock.calls.filter(([type]) => type === 'message')).toHaveLength(0)
    stopOther()
    expect(remove.mock.calls.filter(([type]) => type === 'message')).toHaveLength(1)
  } finally {
    stop()
    stopOther()
    first.remove()
    second.remove()
    add.mockRestore()
    remove.mockRestore()
  }
})

import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'

import { WEWORK_DSH_SLOTS, type WeworkDshSlotName } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

test('retains its slot subscription across rerenders and switches to a replacement runtime', () => {
  const originalRuntime = window.__WEWORK_DSH_UI__
  const release = vi.fn()
  const firstEntries = [{ id: 'first' }]
  const first = {
    getEntries: () => firstEntries,
    subscribe: vi.fn(() => release),
    attach: vi.fn(),
  }
  let notify: (() => void) | undefined
  let entries = [{ id: 'second' }]
  const second = {
    getEntries: () => entries,
    subscribe: vi.fn((_slot: WeworkDshSlotName, listener: () => void) => {
      notify = listener
      return () => {
        notify = undefined
      }
    }),
    attach: vi.fn(),
  }

  window.__WEWORK_DSH_UI__ = first
  const hook = renderHook(() => useDshSlotEntries(WEWORK_DSH_SLOTS.taskStatus))
  try {
    hook.rerender()
    expect(first.subscribe).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()

    window.__WEWORK_DSH_UI__ = second
    hook.rerender()
    expect(release).toHaveBeenCalledTimes(1)
    expect(hook.result.current).toEqual(entries)

    act(() => {
      entries = [{ id: 'updated' }]
      notify?.()
    })
    expect(hook.result.current).toEqual(entries)
  } finally {
    hook.unmount()
    window.__WEWORK_DSH_UI__ = originalRuntime
  }
})

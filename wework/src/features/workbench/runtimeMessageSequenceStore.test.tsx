import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { RuntimeMessageSequenceSnapshot } from '@/api/runtimeMessageSequence'
import {
  confirmRuntimeSequenceTransfer,
  hasObservedRuntimeSequenceTransfer,
  hasPendingRuntimeMessageSequence,
  notifyRuntimeMessageSequenceChanged,
  retainRuntimeMessageSequence,
  useRuntimeMessageSequence,
} from './runtimeMessageSequenceStore'

test('keeps an empty sequence revision for transfers without refreshing the composer', async () => {
  const address = { deviceId: 'sequence-device', taskId: 'empty-sequence' }
  const empty = {
    taskId: address.taskId,
    revision: 0,
    steps: [],
    started: false,
    stopReason: null,
  }
  let snapshot: RuntimeMessageSequenceSnapshot = empty
  const load = async () => snapshot
  const pane = renderHook(() => useRuntimeMessageSequence(load, address))
  const initial = pane.result.current
  await waitFor(() => expect(hasObservedRuntimeSequenceTransfer(address, 'step', 0)).toBe(true))
  expect(pane.result.current).toBe(initial)

  const step = { id: 'step', mode: 'normal' as const, content: 'Continue' }
  snapshot = { ...empty, revision: 1, steps: [step] }
  await act(async () => notifyRuntimeMessageSequenceChanged(address))
  expect(pane.result.current.snapshot?.steps).toEqual([step])

  snapshot = { ...empty, revision: 2 }
  await act(async () => notifyRuntimeMessageSequenceChanged(address))
  expect(hasObservedRuntimeSequenceTransfer(address, 'step', 2)).toBe(true)
  expect(hasPendingRuntimeMessageSequence(address)).toBe(false)
  expect(pane.result.current.snapshot).toMatchObject({ revision: 2, steps: [] })
  pane.unmount()
})

test('refreshes an unseen delivered attempt and observes cancelled transfers after the pane closes', async () => {
  const address = { deviceId: 'sequence-device', taskId: 'sequence-task' }
  const goal = { id: 'goal', mode: 'goal' as const, content: 'Wait for an event' }
  let snapshot: RuntimeMessageSequenceSnapshot = {
    taskId: address.taskId,
    revision: 1,
    steps: [goal],
    started: false,
    stopReason: null,
  }
  const load = vi.fn(async () => snapshot)
  const pane = renderHook(() => useRuntimeMessageSequence(load, address))
  await waitFor(() => expect(pane.result.current.snapshot?.revision).toBe(1))

  const release = retainRuntimeMessageSequence(address)
  expect(release).toBeDefined()
  try {
    snapshot = { ...snapshot, revision: 2, started: true, headAttempt: 'attempt' }
    act(() => notifyRuntimeMessageSequenceChanged({ ...address, deliveredAttempt: 'attempt' }))
    await waitFor(() => expect(pane.result.current.snapshot?.headDelivered).toBe(true))

    pane.unmount()
    expect(hasPendingRuntimeMessageSequence(address)).toBe(true)
    expect(hasObservedRuntimeSequenceTransfer(address, 'removed', 3)).toBe(false)

    load.mockRejectedValueOnce(new Error('offline'))
    vi.useFakeTimers()
    confirmRuntimeSequenceTransfer(address, 3)
    await vi.advanceTimersByTimeAsync(0)
    expect(hasObservedRuntimeSequenceTransfer(address, 'removed', 3)).toBe(false)
    expect(hasPendingRuntimeMessageSequence(address)).toBe(true)

    // A different client removed the follower before this process fetched its append revision.
    snapshot = { ...snapshot, revision: 4 }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(hasObservedRuntimeSequenceTransfer(address, 'removed', 3)).toBe(true)
  } finally {
    vi.useRealTimers()
    release?.()
  }
  expect(hasPendingRuntimeMessageSequence(address)).toBe(false)
})

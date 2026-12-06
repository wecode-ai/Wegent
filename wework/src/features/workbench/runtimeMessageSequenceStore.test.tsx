import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { RuntimeMessageSequenceSnapshot } from '@/api/runtimeMessageSequence'
import {
  hasObservedRuntimeSequenceTransfer,
  hasPendingRuntimeMessageSequence,
  notifyRuntimeMessageSequenceChanged,
  retainRuntimeMessageSequence,
  useRuntimeMessageSequence,
} from './runtimeMessageSequenceStore'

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

    // A different client removed the follower before this process fetched its append revision.
    snapshot = { ...snapshot, revision: 4 }
    notifyRuntimeMessageSequenceChanged(address)
    await waitFor(() =>
      expect(hasObservedRuntimeSequenceTransfer(address, 'removed', 3)).toBe(true)
    )
  } finally {
    release?.()
  }
  expect(hasPendingRuntimeMessageSequence(address)).toBe(false)
})

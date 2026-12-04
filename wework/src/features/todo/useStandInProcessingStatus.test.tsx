import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { StandInExecutorApi, StandInProcessingStatus } from '@/api/standIn'
import { useStandInProcessingStatus } from './useStandInProcessingStatus'

const status = { running: false, awaitingUser: false } as StandInProcessingStatus

it('suspends polling while disabled and rejects a previous API response', async () => {
  let finish!: (value: StandInProcessingStatus) => void
  const first = {
    processingStatus: vi.fn(
      () =>
        new Promise<StandInProcessingStatus>(resolve => {
          finish = resolve
        })
    ),
  } as unknown as StandInExecutorApi
  const second = {
    processingStatus: vi.fn().mockResolvedValue({ ...status, taskId: 'new' }),
  } as unknown as StandInExecutorApi
  const { result, rerender, unmount } = renderHook(
    ({ api, enabled }) => useStandInProcessingStatus(api, 7, 'mac', enabled),
    { initialProps: { api: first, enabled: false } }
  )
  expect(first.processingStatus).not.toHaveBeenCalled()
  rerender({ api: first, enabled: true })
  expect(first.processingStatus).toHaveBeenCalledTimes(1)
  rerender({ api: second, enabled: true })
  expect(result.current.status).toBeNull()
  await waitFor(() => expect(result.current.status?.taskId).toBe('new'))
  await act(async () => finish({ ...status, taskId: 'old' }))
  expect(result.current.status?.taskId).toBe('new')
  rerender({ api: second, enabled: false })
  expect(result.current.status).toBeNull()
  expect(result.current.error).toBeNull()
  unmount()
})

it('retains status on read failure and allows explicit status and error updates', async () => {
  vi.useFakeTimers()
  try {
    const processingStatus = vi.fn().mockResolvedValue(status)
    const api = { processingStatus } as unknown as StandInExecutorApi
    const { result, unmount } = renderHook(() => useStandInProcessingStatus(api, 7, 'mac', true))
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.status).toBe(status)
    processingStatus.mockRejectedValueOnce({ code: 'device_offline' })
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    expect(result.current.status).toBe(status)
    expect(result.current.error).toContain('执行设备离线')
    act(() => result.current.setStatus({ ...status, taskId: 'checked' }))
    expect(result.current.status?.taskId).toBe('checked')
    expect(result.current.error).toContain('执行设备离线')
    act(() => result.current.setError(null))
    expect(result.current.error).toBeNull()
    expect(result.current.status?.taskId).toBe('checked')
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('retains only same-scope counts on partial feedback failures and replaces them on recovery', async () => {
  vi.useFakeTimers()
  try {
    const first = {
      dingTalkAmbiguousCount: 2,
      dingTalkDeletedCount: 1,
      issueDeletedByRole: { '@primary': 3, allocator: 4 },
      issueRetentionGapsByRole: { allocator: 1 },
    }
    const processingStatus = vi.fn().mockResolvedValue({ ...status, feedbackAttention: first })
    const api = { processingStatus } as unknown as StandInExecutorApi
    const { result, rerender, unmount } = renderHook(
      ({ userId, deviceId }) => useStandInProcessingStatus(api, userId, deviceId, true),
      { initialProps: { userId: 7, deviceId: 'mac' } }
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.status?.feedbackAttention).toEqual(first)
    processingStatus.mockResolvedValue({
      ...status,
      feedbackAttention: {
        // The gap count and DingTalk are healthy, but Issue recovery failed.
        dingTalkAmbiguousCount: 0,
        dingTalkDeletedCount: 0,
        issueRetentionGapsByRole: {},
        errors: { issueDeleted: 'stand_in_settings' },
      },
    })
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    expect(result.current.status?.feedbackAttention).toEqual({
      dingTalkAmbiguousCount: 0,
      dingTalkDeletedCount: 0,
      issueDeletedByRole: first.issueDeletedByRole,
      issueRetentionGapsByRole: {},
      errors: { issueDeleted: 'stand_in_settings' },
    })
    processingStatus.mockResolvedValue({
      ...status,
      feedbackAttention: {
        issueDeletedByRole: {},
        issueRetentionGapsByRole: { '@primary': 2 },
        errors: { dingTalk: 'control_storage_failed' },
      },
    })
    await act(() => result.current.reload())
    expect(result.current.status?.feedbackAttention).toEqual({
      dingTalkAmbiguousCount: 0,
      dingTalkDeletedCount: 0,
      issueDeletedByRole: {},
      issueRetentionGapsByRole: { '@primary': 2 },
      errors: { dingTalk: 'control_storage_failed' },
    })
    // Authority is a separate boundary even if the request identity is unchanged.
    act(() =>
      result.current.setStatus({
        ...status,
        feedbackAttention: { errors: { owner: 'permission_denied' } },
      })
    )
    expect(result.current.status?.feedbackAttention).toEqual({
      errors: { owner: 'permission_denied' },
    })
    act(() => result.current.setStatus({ ...status, feedbackAttention: first }))
    processingStatus.mockResolvedValue({
      ...status,
      feedbackAttention: {
        errors: { issueDeleted: 'stand_in_settings', dingTalk: 'control_storage_failed' },
      },
    })
    rerender({ userId: 8, deviceId: 'other' })
    expect(result.current.status).toBeNull()
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.status?.feedbackAttention).toEqual({
      errors: { issueDeleted: 'stand_in_settings', dingTalk: 'control_storage_failed' },
    })
    // Legacy Executors can omit feedbackAttention entirely; successful empty
    // results and a capability-less response must clear previous errors.
    processingStatus.mockResolvedValue(status)
    await act(() => result.current.reload())
    expect(result.current.status).toBe(status)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

import { afterEach, expect, it, vi } from 'vitest'
import { subscribeDshExecutorEvents } from '@/api/dsh/executorTransport'
import {
  discoverMissingLocalQuotas,
  localQuotaAvailability,
  observeLocalQuotaCapability,
} from '@/api/local/localQuotaAvailability'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { claudeUsageService } from '@/providers/claudecode/usage'
import { createReportedQuota } from './reportedQuota'

vi.mock('@/api/dsh/executorTransport', () => ({
  subscribeDshExecutorEvents: vi.fn(() => () => {}),
}))
vi.mock('@/desktop/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))

function emit(event: string, runtime = 'claude_code') {
  const listener = vi.mocked(subscribeDshExecutorEvents).mock.lastCall![0]
  listener({ event, payload: { runtime }, protocolVersion: 1, sequence: 1, emittedAt: '' })
}

afterEach(() => {
  vi.restoreAllMocks()
  observeLocalQuotaCapability('claude_code')(null)
  vi.clearAllMocks()
  vi.useRealTimers()
})

it('restores once in a ready window without a catalog, even if a catalog arrives later', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  const read = vi.mocked(requestLocalExecutor).mockResolvedValue({
    '7d': { remainingFraction: 0.5, resetsAt: 10 },
  })
  const catalog = vi.spyOn(localQuotaAvailability, 'getSnapshot').mockReturnValueOnce({})
  const quota = createReportedQuota('claude_code', 'account', claudeUsageService)
  const release = quota.observe(vi.fn(), false)
  expect(read).not.toHaveBeenCalled()
  catalog.mockReturnValueOnce({ discoverMissing: true })
  discoverMissingLocalQuotas()
  await vi.advanceTimersByTimeAsync(0)
  expect(quota.getSnapshot().data?.windows[0]?.percent).toBe(50)
  observeLocalQuotaCapability('claude_code')({ available: true, scope: null })
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(1)
  release()
})

it('restores a retained report once even if catalog availability changes after a turn', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  const read = vi.mocked(requestLocalExecutor).mockResolvedValue({
    '5h': { remainingFraction: 0.25, resetsAt: 10 },
  })
  const publish = () => observeLocalQuotaCapability('claude_code')({ available: true, scope: null })
  publish()
  const quota = createReportedQuota('claude_code', 'account', claudeUsageService)
  const release = quota.observe(vi.fn(), false)
  await vi.advanceTimersByTimeAsync(0)
  expect(quota.getSnapshot().data?.windows[0]?.percent).toBe(25)
  observeLocalQuotaCapability('claude_code')(null)
  emit('response.completed')
  await vi.advanceTimersByTimeAsync(0)
  publish()
  expect(read).toHaveBeenCalledTimes(2)
  release()
})

it('expires each reported window after reattaching without polling or reading per delta', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  const read = vi.mocked(requestLocalExecutor).mockResolvedValue({
    '5h': { remainingFraction: 0, resetsAt: 2 },
    '7d': { remainingFraction: 0.25, resetsAt: 3 },
  })
  const quota = createReportedQuota('claude_code', 'account', claudeUsageService)
  const release = quota.observe(vi.fn(), false)
  emit('response.completed', 'codex')
  emit('response.output_text.delta')
  expect(read).not.toHaveBeenCalled()
  emit('response.completed')
  await vi.advanceTimersByTimeAsync(0)
  expect(quota.getSnapshot().data?.windows.map(w => w.percent)).toEqual([0, 25])
  release()
  const detach = quota.observe(vi.fn(), true)
  await vi.advanceTimersByTimeAsync(1000)
  expect(quota.getSnapshot().data?.windows.map(w => w.percent)).toEqual([25])
  await vi.advanceTimersByTimeAsync(1000)
  expect(quota.getSnapshot().data?.status).toBe('none')
  expect(read).toHaveBeenCalledTimes(2)
  detach()
})

it('expires retained windows while a refresh is pending and accepts its new report', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  const refresh = Promise.withResolvers<unknown>()
  const read = vi
    .mocked(requestLocalExecutor)
    .mockResolvedValueOnce({ '5h': { remainingFraction: 0.75, resetsAt: 2 } })
    .mockReturnValueOnce(refresh.promise)
  const quota = createReportedQuota('claude_code', 'account', claudeUsageService)
  const release = quota.observe(vi.fn(), true)
  await vi.advanceTimersByTimeAsync(500)
  emit('response.completed')
  expect(quota.getSnapshot().data?.windows[0]?.percent).toBe(75)
  await vi.advanceTimersByTimeAsync(500)
  expect(quota.getSnapshot()).toMatchObject({ status: 'loading', data: { status: 'none' } })
  refresh.resolve({ '5h': { remainingFraction: 0.5, resetsAt: 4 } })
  await vi.advanceTimersByTimeAsync(0)
  expect(quota.getSnapshot().data?.windows[0]?.percent).toBe(50)
  expect(read).toHaveBeenCalledTimes(2)
  release()
})

it('discards a pending account report when the local executor changes', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  vi.mocked(requestLocalExecutor).mockResolvedValue({
    '5h': { remainingFraction: 0.25, resetsAt: 3 },
  })
  const quota = createReportedQuota('claude_code', 'account', claudeUsageService)
  const release = quota.observe(vi.fn(), true)
  emit('response.completed')
  emit('executor.runtime_replaced')
  await vi.advanceTimersByTimeAsync(0)
  expect(quota.getSnapshot().data?.status).toBe('none')
  release()
})

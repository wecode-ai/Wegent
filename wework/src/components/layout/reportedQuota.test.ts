import { afterEach, expect, it, vi } from 'vitest'
import { subscribeDshExecutorEvents } from '@/api/dsh/executorTransport'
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
  vi.clearAllMocks()
  vi.useRealTimers()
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

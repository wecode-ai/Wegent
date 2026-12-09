import { expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import {
  getLocalExecutorCloudConnectionStatus,
  refreshLocalExecutorCloudConnectionStatus,
  resetLocalExecutorCloudConnectionStatus,
  setLocalExecutorCloudConnectionStatus,
  subscribeLocalExecutorCloudConnectionStatus,
} from './localExecutorCloudConnectionStatus'

vi.mock('@/desktop/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))

test('an unchanged status invalidates an older read without waking subscribers', async () => {
  const current = { apiBaseUrl: 'https://example.test', connected: true }
  setLocalExecutorCloudConnectionStatus(current)
  const snapshot = getLocalExecutorCloudConnectionStatus()
  const notify = vi.fn()
  const unsubscribe = subscribeLocalExecutorCloudConnectionStatus(notify)
  try {
    vi.mocked(requestLocalExecutor).mockResolvedValueOnce({ configured: true, connected: false })
    const pending = refreshLocalExecutorCloudConnectionStatus(current.apiBaseUrl)
    setLocalExecutorCloudConnectionStatus(current)
    expect(await pending).toBeNull()
    expect(getLocalExecutorCloudConnectionStatus()).toBe(snapshot)
    expect(notify).not.toHaveBeenCalled()

    setLocalExecutorCloudConnectionStatus({ ...current, connected: false })
    expect(getLocalExecutorCloudConnectionStatus().connected).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    unsubscribe()
    resetLocalExecutorCloudConnectionStatus()
  }
})

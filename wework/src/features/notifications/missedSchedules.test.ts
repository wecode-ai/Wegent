import { beforeEach, expect, test, vi } from 'vitest'
import { createMissedSchedulesSource } from './missedSchedules'

const executor = vi.hoisted(() => ({
  request: vi.fn(),
  emit: undefined as unknown as (event: { event: string }) => void,
}))

vi.mock('@/lib/runtime-environment', async original => ({
  ...(await original<object>()),
  isElectronRuntime: () => true,
}))
vi.mock('@/desktop/localExecutor', () => ({
  requestLocalExecutor: executor.request,
  subscribeLocalExecutorEvents: async (listener: typeof executor.emit) => {
    executor.emit = listener
    return () => {}
  },
}))

const missed = (automationId: string, recordedAt: string) => ({
  automationId,
  name: automationId,
  scheduledFor: recordedAt,
  recordedAt,
})

beforeEach(() => {
  localStorage.clear()
  executor.request.mockReset()
})

// Desktop E2E cannot hold the window back until after the executor's first check.
test('the first launch reports a miss recorded before the window asked', async () => {
  const report = missed('report', '2026-01-01T09:00:30Z')
  executor.request.mockResolvedValue({ since: '2026-01-01T09:00:00Z', items: [report] })
  const source = createMissedSchedulesSource()
  const unsubscribe = source.subscribe(() => {})

  await vi.waitFor(() => expect(source.getSnapshot()?.schedules).toEqual([report]))
  expect(executor.request).toHaveBeenCalledWith('runtime.automation_runs.missed', {})

  // Until it is read, the next request starts from the same launch.
  executor.emit({ event: 'runtime.automation_runs.missed' })
  expect(executor.request).toHaveBeenLastCalledWith('runtime.automation_runs.missed', {
    since: '2026-01-01T09:00:00Z',
  })
  unsubscribe()
})

// Desktop E2E cannot place the click between a new event and its response.
test('reading a notice keeps a newer miss that is still loading', async () => {
  localStorage.setItem('wework.missed-schedules:read-at', '2026-01-01T09:00:00Z')
  const older = missed('older', '2026-01-01T10:00:00Z')
  const newer = missed('newer', '2026-01-01T11:00:00Z')
  executor.request.mockResolvedValueOnce({ items: [older] })
  const source = createMissedSchedulesSource()
  const unsubscribe = source.subscribe(() => {})
  await vi.waitFor(() => expect(source.getSnapshot()?.schedules).toEqual([older]))

  executor.request.mockResolvedValue({ items: [newer] })
  executor.emit({ event: 'runtime.automation_runs.missed' })
  source.markRead()

  await vi.waitFor(() => expect(source.getSnapshot()?.schedules).toEqual([newer]))
  expect(executor.request).toHaveBeenLastCalledWith('runtime.automation_runs.missed', {
    since: older.recordedAt,
  })
  unsubscribe()
})

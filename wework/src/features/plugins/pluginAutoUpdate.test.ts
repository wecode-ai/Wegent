import { expect, test, vi } from 'vitest'
import { ApiError } from '@/api/http'
import { subscribeOperationResults, type OperationResult } from '@/telemetry/operationBus'
import { runPluginAutoUpdate } from './pluginAutoUpdate'

test('an empty reconciliation emits no update and a throttled batch records its bounded stage', async () => {
  const events: OperationResult[] = []
  const unsubscribe = subscribeOperationResults(event => events.push(event))
  const dependencies = {
    updateBatch: async () => ({ updated: [], updatedCount: 0, remainingCount: 0 }),
    readPendingInstalls: async () => [],
    syncPlugin: vi.fn(),
  }
  try {
    await runPluginAutoUpdate(dependencies)
    expect(events).toEqual([])
    const error = new ApiError('private server detail', 429)
    await expect(
      runPluginAutoUpdate({
        ...dependencies,
        updateBatch: async () => {
          throw error
        },
      })
    ).rejects.toBe(error)
    expect(events).toEqual([
      { key: 'plugin.auto_update', outcome: 'failed', failureStage: 'rate_limited' },
    ])
  } finally {
    unsubscribe()
  }
})

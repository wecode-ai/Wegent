import { expect, test, vi } from 'vitest'
import { ApiError } from '@/api/http'
import { subscribeOperationResults, type OperationResult } from '@/telemetry/operationBus'
import { pendingPluginSyncTargets, runPluginAutoUpdate } from './pluginAutoUpdate'
import { item } from './pluginMarketplaceCache.test-fixtures'

test.each(['pending', 'failed'] as const)(
  'does not deliver cloud builtins to this desktop during %s repair',
  state => {
    const cloudBuiltin = item({
      id: 1,
      name: 'wework-docs',
      installedPluginId: 77,
      builtinCloud: true,
      currentDeviceInstallation: {
        deviceId: 'app-record-84',
        desiredReleaseId: 2,
        actualReleaseId: state === 'failed' ? 1 : null,
        state,
        attemptCount: 0,
        updatedAt: '',
      },
    })
    const personal = item({
      id: 2,
      name: cloudBuiltin.name,
      installedPluginId: 78,
      visibility: 'personal',
      ownerUserId: 1,
    })
    const ordinary = item({ id: 3, name: 'ordinary', installedPluginId: 79, builtinCloud: false })
    expect(pendingPluginSyncTargets([cloudBuiltin, personal, ordinary])).toEqual([
      { installedPluginId: 78, version: '1.0.0' },
      { installedPluginId: 79, version: '1.0.0' },
    ])
    expect(cloudBuiltin.installedPluginId).toBe(77)
    expect(cloudBuiltin.currentDeviceInstallation?.state).toBe(state)
  }
)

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

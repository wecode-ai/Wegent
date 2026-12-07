import { expect, test, vi } from 'vitest'
import { ExpiredPluginInventoryRequest } from '@/api/local/codexInstalledCatalog'
import { createLocalCodexPluginApi } from '@/api/local/codexPlugins'
import { scheduleIdleTask } from '@/features/idle-tasks/idleTaskScheduler'
import { trackPluginEvent } from '@/telemetry/businessEvents'
import { startPluginAutoUpdatePass } from './pluginAutoUpdatePass'

vi.mock('@wegent/chat-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@wegent/chat-core')>()),
  createSocketClient: () => ({
    socket: { on: vi.fn(), off: vi.fn() },
    ensureConnected: async () => undefined,
    dispose: vi.fn(),
  }),
}))
vi.mock('@/features/idle-tasks/idleTaskScheduler', () => ({ scheduleIdleTask: vi.fn() }))
vi.mock('@/telemetry/businessEvents', async importOriginal => ({
  ...(await importOriginal<typeof import('@/telemetry/businessEvents')>()),
  trackPluginEvent: vi.fn(),
}))

test.each([
  { error: new ExpiredPluginInventoryRequest(), failures: 0 },
  { error: new Error('Installed inventory is unavailable'), failures: 1 },
])('records $failures automatic update failures for $error', async ({ error, failures }) => {
  vi.clearAllMocks()
  const localPluginApi = createLocalCodexPluginApi()
  vi.spyOn(localPluginApi, 'listInstalledPlugins').mockRejectedValue(error)
  vi.mocked(scheduleIdleTask).mockReturnValue(() => {})
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const pass = startPluginAutoUpdatePass({
    owner: {
      apiBaseUrl: 'http://localhost',
      token: 'test-token',
      socketBaseUrl: 'http://localhost',
      socketPath: '/socket',
    },
    localSyncAvailable: false,
    localPluginApi,
    accountSignal: new AbortController().signal,
  })
  try {
    await vi.waitFor(() => expect(scheduleIdleTask).toHaveBeenCalledOnce())
    const [, run] = vi.mocked(scheduleIdleTask).mock.calls[0]
    await run()
    expect(localPluginApi.listInstalledPlugins).toHaveBeenCalledOnce()
    expect(trackPluginEvent).toHaveBeenCalledTimes(failures)
    expect(warning).toHaveBeenCalledTimes(failures)
    if (failures) {
      expect(trackPluginEvent).toHaveBeenCalledWith('operation_failed', {
        operation: 'plugin_auto_update',
      })
      expect(warning).toHaveBeenCalledWith('[Plugins] Automatic update check failed', error)
    }
  } finally {
    pass.dispose()
    warning.mockRestore()
  }
})

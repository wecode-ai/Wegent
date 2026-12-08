import { expect, it, vi } from 'vitest'
import { createHybridWorkbenchServices } from './hybridServices'

const mocks = vi.hoisted(() => ({
  request: vi.fn().mockResolvedValue({ accepted: true }),
  cancelOverHttp: vi.fn().mockResolvedValue({ accepted: true }),
}))

vi.mock('@/api/backend/runtimeIpc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/backend/runtimeIpc')>()),
  createCloudRuntimeIpcClient: () => ({ request: mocks.request, subscribe: () => () => {} }),
}))

vi.mock('@/api/backend/backendServices', () => ({
  createBackendWorkbenchServices: () => ({
    deviceApi: {
      listDevices: async () => [
        {
          device_id: 'app-remote',
          execution_target_id: 'app-remote',
          device_type: 'app',
          status: 'online',
          runtime_features: { remoteTaskAccess: { version: 1, enabled: true } },
        },
      ],
    },
    runtimeWorkApi: { cancelRuntimeTask: mocks.cancelOverHttp },
    modelApi: {},
    attachmentApi: {},
    projectApi: {},
    taskApi: {},
    teamApi: {},
  }),
}))

vi.mock('@/api/local/localServices', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/local/localServices')>()),
  createLocalAppServices: () => ({ deviceApi: { listDevices: async () => [] } }),
}))

it('preserves the message ID on App Socket cancellation and uses HTTP for task cancellation', async () => {
  const { cloudBackgroundApi, runtimeWorkApi } = createHybridWorkbenchServices({
    apiBaseUrl: 'https://example.test/api',
    socketBaseUrl: 'https://example.test',
    socketPath: '/socket.io',
    token: 'test',
    user: { id: 1, user_name: 'tester', email: 'tester@example.test' },
  })
  const address = { deviceId: 'app-remote', taskId: 'task-1', workspacePath: '/workspace' }
  const message = { ...address, clientUserMessageId: 'pending-message' }

  await cloudBackgroundApi!.listDevices()
  await runtimeWorkApi!.cancelRuntimeTask(message)
  await runtimeWorkApi!.cancelRuntimeTask(address)

  expect(mocks.request).toHaveBeenCalledExactlyOnceWith(
    'runtime.tasks.cancel',
    message,
    address.deviceId,
    30_000
  )
  expect(mocks.cancelOverHttp).toHaveBeenCalledExactlyOnceWith(address)
})

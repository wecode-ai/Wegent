import { describe, expect, it, vi } from 'vitest'
import type { RuntimeTaskForkRequest } from '@/types/api'
import { createHybridWorkbenchServices } from './hybridServices'

const mocks = vi.hoisted(() => ({
  request: vi.fn().mockResolvedValue({ accepted: true }),
  forkOverHttp: vi.fn().mockResolvedValue({ accepted: true }),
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
    runtimeWorkApi: { forkRuntimeTask: mocks.forkOverHttp },
    modelApi: {},
    attachmentApi: {},
    projectApi: {},
    taskApi: {},
    teamApi: {},
  }),
}))

vi.mock('@/api/local/localServices', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/local/localServices')>()),
  createLocalAppServices: () => ({
    deviceApi: {
      listDevices: async () => [{ device_id: 'local-device', device_type: 'local', status: 'online' }],
    },
    attachmentApi: {},
    projectApi: {},
  }),
}))

describe('hybrid App task forks', () => {
  it('uses the remote App Socket for a same-device turn and HTTP for transfers', async () => {
    const { runtimeWorkApi } = createHybridWorkbenchServices({
      apiBaseUrl: 'https://example.test/api',
      socketBaseUrl: 'https://example.test',
      socketPath: '/socket.io',
      token: 'test',
      user: { id: 1, user_name: 'tester', email: 'tester@example.test' },
    })
    const request: RuntimeTaskForkRequest = {
      source: { deviceId: 'app-remote', taskId: 'source', workspacePath: '/workspace' },
      target: { deviceId: 'app-remote', workspacePath: '/workspace' },
      modelSelection: { modelName: 'target-model', modelType: 'runtime' },
    }
    const sameDeviceTurn = { ...request, lastTurnId: 'original-turn' }
    const crossDeviceTurn = {
      ...sameDeviceTurn,
      source: { ...request.source, deviceId: 'other-device' },
    }

    await runtimeWorkApi!.forkRuntimeTask(sameDeviceTurn)
    await runtimeWorkApi!.forkRuntimeTask(request)
    await runtimeWorkApi!.forkRuntimeTask(crossDeviceTurn)

    expect(mocks.request).toHaveBeenCalledExactlyOnceWith(
      'runtime.tasks.fork_at_turn',
      { ...sameDeviceTurn, taskId: request.source.taskId },
      'app-remote'
    )
    expect(mocks.forkOverHttp.mock.calls).toEqual([[request], [crossDeviceTurn]])
  })
})

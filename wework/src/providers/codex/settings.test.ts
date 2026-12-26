import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { DshExecutorTransportError, requestDshExecutor } from '@/api/dsh/executorTransport'
import {
  ensureLocalExecutorStarted,
  resetLocalExecutorStateForTests,
} from '@/desktop/localExecutor'
import { deferred, mockStartup } from '@/desktop/localExecutor.test-fixtures'
import { saveLocalCodexTransport } from './settings'

vi.mock('@/api/dsh/executorTransport', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/dsh/executorTransport')>()),
  describeDshExecutor: vi.fn(),
  requestDshExecutor: vi.fn(),
}))

afterEach(resetLocalExecutorStateForTests)

it('rebuilds a conflicting transport edit after bundled plugins finish publishing', async () => {
  mockStartup()
  const request = vi.mocked(requestDshExecutor)
  const startup = request.getMockImplementation()!
  const publishing = deferred<void>()
  const release = deferred<void>()
  const conflict = deferred<void>()
  const reads: string[] = []
  const writes: unknown[] = []
  let version = 'old'
  request.mockImplementation(async (method, params) => {
    if (method === 'runtime.codex.plugin.sync_bundled') {
      publishing.resolve()
      await release.promise
      version = 'published'
      return { status: 'ready', updated: true }
    }
    if (method !== 'codex.app_server_request') return startup(method, params)
    if (params?.method === 'config/read') {
      reads.push(version)
      const config =
        version === 'published' ? { model_providers: { '~': { name: 'Existing provider' } } } : {}
      return { layers: [{ name: { type: 'user' }, version, config }] }
    }
    if (params?.method === 'config/value/write') {
      writes.push(params.params)
      if (version === 'old') {
        version = 'registered'
        conflict.resolve()
        throw new DshExecutorTransportError(
          'codex_app_server_request_failed',
          'Configuration was modified since last read. Fetch latest version and retry.'
        )
      }
    }
    return {}
  })

  await ensureLocalExecutorStarted()
  await publishing.promise
  const save = saveLocalCodexTransport('websocket')
  await conflict.promise
  // Drain the conflict handler without letting the background write finish.
  await setImmediate()
  release.resolve()
  await save

  expect(reads).toEqual(['old', 'published'])
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual({
    keyPath: 'model_providers."~"',
    value: { supports_websockets: true },
    mergeStrategy: 'upsert',
    expectedVersion: 'published',
  })
})

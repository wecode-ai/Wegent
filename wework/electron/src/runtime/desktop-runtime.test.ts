import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostCapabilityRouter } from '../host/capability-router.js'
import { HostPipeServer } from '../host/host-pipe.js'
import {
  DesktopRuntime,
  type CoreDshHandle,
  type DesktopRuntimeOptions,
  type ManagedExecutorHandle,
} from './desktop-runtime.js'
import type { DshRuntimeOptions } from './dsh-runtime.js'
import { assertExecutorWorkbenchCompatibility } from './workbench-executor-schema.js'
import { migrateCodexProviderState } from './codex-provider-upgrade.js'
import { CoreDshPluginManager } from './core-dsh-plugin-manager.js'
import type { ModelConfigurationStore } from '../host/model-configuration-store.js'

vi.mock('./workbench-executor-schema.js', () => ({
  assertExecutorWorkbenchCompatibility: vi.fn(),
}))
vi.mock('./codex-provider-upgrade.js', () => ({ migrateCodexProviderState: vi.fn() }))

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

class FakeCoreDsh implements CoreDshHandle {
  startCalls = 0
  stopCalls = 0
  startHang: Deferred<void> | null = null
  stopHang: Deferred<void> | null = null

  async start(): Promise<void> {
    this.startCalls += 1
    if (this.startHang) await this.startHang.promise
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    if (this.stopHang) await this.stopHang.promise
  }

  url(): string {
    return 'http://127.0.0.1:1/'
  }

  pid(): number | null {
    return 1
  }
}

class FakeExecutor implements ManagedExecutorHandle {
  startCalls = 0
  stopCalls = 0
  startHang: Deferred<void> | null = null
  requestHang: Deferred<unknown> | null = null
  readonly requests: string[] = []

  async start(): Promise<void> {
    this.startCalls += 1
    if (this.startHang) await this.startHang.promise
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
  }

  environment(): NodeJS.ProcessEnv {
    return { WEGENT_APP_IPC_TOKEN: 'test-token' }
  }

  async request<Result>(method: string): Promise<Result> {
    this.requests.push(method)
    if (this.requestHang) return (await this.requestHang.promise) as Result
    return undefined as Result
  }

  async createScopedPersonalTask(): Promise<never> {
    throw new Error('Owner task creation is not implemented by the fixture')
  }

  async respondToScopedPersonalApproval(): Promise<never> {
    throw new Error('Owner approval is not implemented by the fixture')
  }

  async sendScopedPersonalMessage(): Promise<never> {
    throw new Error('Owner message is not implemented by the fixture')
  }

  async invalidatePortableAccount(): Promise<void> {}

  async readScopedPortableFeed(): Promise<never> {
    throw new Error('Owner history feed is not implemented by the fixture')
  }

  pid(): number | null {
    return 2
  }
}

const prepareState = vi.hoisted(() => ({
  prepareCalls: 0,
  resolveLaunch: null as ((value: unknown) => void) | null,
}))

const deviceIdentityState = vi.hoisted(() => ({
  pending: false,
  resolve: null as ((value: string) => void) | null,
}))

vi.mock('./core-dsh-runtime.js', () => ({
  prepareCoreDshRuntime: vi.fn(() => {
    prepareState.prepareCalls += 1
    return new Promise(resolve => {
      prepareState.resolveLaunch = resolve
    })
  }),
  createCoreDshLaunch: vi.fn((runtime, port, startupPatch?: string) => ({
    ...runtime,
    args: [
      ...(runtime.args ?? []),
      ...(startupPatch ? ['--patch', startupPatch] : []),
      '--port',
      String(port),
    ],
  })),
}))

vi.mock('./desktop-device-id.js', async importOriginal => {
  const original = await importOriginal<typeof import('./desktop-device-id.js')>()
  return {
    ...original,
    resolveDesktopDeviceId: vi.fn(
      (options: Parameters<typeof original.resolveDesktopDeviceId>[0]) => {
        if (!deviceIdentityState.pending) return original.resolveDesktopDeviceId(options)
        return new Promise<string>(resolve => {
          deviceIdentityState.resolve = resolve
        })
      }
    ),
  }
})

vi.mock('systeminformation', () => ({
  system: vi.fn(async () => ({ uuid: '12345678-1234-5678-9abc-123456789abc' })),
}))

const created: FakeCoreDsh[] = []
const createdOptions: DshRuntimeOptions[] = []
const hostPipe = new HostPipeServer(new HostCapabilityRouter())
let nextStartHang: Deferred<void> | null = null

function createCoreDsh(options: DshRuntimeOptions): CoreDshHandle {
  createdOptions.push(options)
  const fake = new FakeCoreDsh()
  fake.startHang = nextStartHang
  created.push(fake)
  return fake
}

function createRuntime(
  environment: NodeJS.ProcessEnv,
  overrides: Partial<DesktopRuntimeOptions> = {}
): DesktopRuntime {
  return new DesktopRuntime({
    applicationId: 'io.wecode.wework',
    environment,
    dataDirectory: '/tmp/wework-desktop-runtime-test/data',
    logDirectory: '/tmp/wework-desktop-runtime-test/logs',
    hostPipe,
    createCoreDsh,
    ...overrides,
  })
}

const EXTERNAL_DSH = { WEWORK_CORE_DSH_URL: 'http://127.0.0.1:1' }

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('DesktopRuntime lifecycle generation', () => {
  beforeEach(() => {
    vi.mocked(migrateCodexProviderState).mockReset().mockResolvedValue(undefined)
    vi.mocked(assertExecutorWorkbenchCompatibility).mockReset().mockResolvedValue(undefined)
    created.length = 0
    createdOptions.length = 0
    prepareState.prepareCalls = 0
    prepareState.resolveLaunch = null
    deviceIdentityState.pending = false
    deviceIdentityState.resolve = null
    nextStartHang = null
  })

  afterEach(async () => {
    prepareState.resolveLaunch = null
  })

  test('keeps an unconfirmed executor through desktop startup and repeated shutdown', async () => {
    const executor = new FakeExecutor()
    const createExecutor = vi.fn(() => executor)
    vi.spyOn(executor, 'stop').mockRejectedValue(new Error('Executor exit was not confirmed'))
    const runtime = createRuntime(
      { ...EXTERNAL_DSH, WEWORK_EXECUTOR_PATH: '/executor' },
      { createExecutor }
    )
    await runtime.start()

    await expect(runtime.stop()).rejects.toThrow('Executor exit was not confirmed')
    await runtime.start()
    expect(runtime.state()).toMatchObject({ ready: true, executorUnavailable: true })
    expect(createExecutor).toHaveBeenCalledOnce()
    await expect(runtime.requestExecutor('test')).rejects.toThrow('Managed executor is unavailable')
    await expect(runtime.stop()).rejects.toThrow('Executor exit was not confirmed')
  })

  test('retries required executor startup after the previous shutdown is confirmed', async () => {
    const previous = new FakeExecutor()
    const replacement = new FakeExecutor()
    const createExecutor = vi.fn().mockReturnValueOnce(previous).mockReturnValue(replacement)
    const stop = vi.spyOn(previous, 'stop').mockRejectedValue(new Error('Exit is unconfirmed'))
    const runtime = createRuntime(
      { ...EXTERNAL_DSH, WEWORK_EXECUTOR_PATH: '/executor' },
      { createExecutor, requireExecutor: true }
    )
    await runtime.start()
    await expect(runtime.stop()).rejects.toThrow('Exit is unconfirmed')
    await expect(runtime.start()).rejects.toThrow('Exit is unconfirmed')
    expect(createExecutor).toHaveBeenCalledOnce()

    stop.mockResolvedValue(undefined)
    await runtime.start()
    expect(runtime.state()).toMatchObject({ ready: true })
    expect(runtime.state().executorUnavailable).toBeUndefined()
    expect(createExecutor).toHaveBeenCalledTimes(2)
    await runtime.stop()
  })

  test.each(['pending', 'failed'])(
    'opens Core while initial local model synchronization is %s',
    async state => {
      const executor = new FakeExecutor()
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const read =
        state === 'pending'
          ? vi.fn(() => new Promise(() => {}))
          : vi.fn().mockRejectedValue(new Error('Model store unavailable'))
      const runtime = createRuntime(
        { ...EXTERNAL_DSH, WEWORK_EXECUTOR_PATH: '/executor' },
        {
          createExecutor: () => executor,
          modelConfiguration: { read } as unknown as ModelConfigurationStore,
        }
      )
      try {
        await runtime.start()
        expect(runtime.state().ready).toBe(true)
        expect(created[0].startCalls).toBe(1)
        if (state === 'failed') await vi.waitFor(() => expect(warning).toHaveBeenCalled())
      } finally {
        await runtime.stop()
        warning.mockRestore()
      }
    }
  )

  test('a pending model read cannot stall or write into a restarted executor', async () => {
    const oldRead = deferred<{ providers: unknown[] }>()
    const configuration = {
      read: vi
        .fn()
        .mockImplementationOnce(() => oldRead.promise)
        .mockResolvedValue({ providers: [] }),
      runtime: vi.fn().mockResolvedValue({ models: [] }),
    }
    const executors = [new FakeExecutor(), new FakeExecutor()]
    const runtime = createRuntime(
      { ...EXTERNAL_DSH, WEWORK_EXECUTOR_PATH: '/executor' },
      {
        createExecutor: () => executors[created.length],
        modelConfiguration: configuration as unknown as ModelConfigurationStore,
      }
    )
    try {
      await runtime.start()
      const queuedOldSync = runtime.syncLocalModels()
      await runtime.stop()
      await runtime.start()
      await vi.waitFor(() =>
        expect(executors[1].requests).toEqual(['runtime.runner.local_models.replace'])
      )
      oldRead.resolve({ providers: [] })
      await queuedOldSync
      expect(executors[0].requests).toEqual([])
      expect(executors[1].requests).toEqual(['runtime.runner.local_models.replace'])
      expect(configuration.runtime).toHaveBeenCalledOnce()
    } finally {
      await runtime.stop()
    }
  })

  test('resyncs local models and notifies host when the managed executor restarts unexpectedly', async () => {
    const executor = new FakeExecutor()
    let capturedOnRestarted: (() => void) | undefined
    const onExecutorRestarted = vi.fn()
    const configuration = {
      read: vi.fn().mockResolvedValue({ providers: [] }),
      runtime: vi.fn().mockResolvedValue({ models: [] }),
    }
    const runtime = createRuntime(
      { ...EXTERNAL_DSH, WEWORK_EXECUTOR_PATH: '/executor' },
      {
        createExecutor: options => {
          capturedOnRestarted = options.onRestarted
          return executor
        },
        modelConfiguration: configuration as unknown as ModelConfigurationStore,
        onExecutorRestarted,
      }
    )
    try {
      await runtime.start()
      await vi.waitFor(() =>
        expect(executor.requests).toEqual(['runtime.runner.local_models.replace'])
      )
      expect(onExecutorRestarted).not.toHaveBeenCalled()

      capturedOnRestarted?.()
      await vi.waitFor(() =>
        expect(executor.requests).toEqual([
          'runtime.runner.local_models.replace',
          'runtime.runner.local_models.replace',
        ])
      )
      expect(onExecutorRestarted).toHaveBeenCalledOnce()
    } finally {
      await runtime.stop()
    }

    capturedOnRestarted?.()
    expect(onExecutorRestarted).toHaveBeenCalledOnce()
  })

  test('publishes device model interfaces during Core startup and removes disabled entries', async () => {
    const executor = new FakeExecutor()
    const request = vi.spyOn(executor, 'request')
    const configuration = {
      read: vi.fn().mockResolvedValue({ providers: [] }),
      runtime: vi.fn().mockResolvedValue({
        models: [
          {
            provider: {
              id: 'company',
              name: 'Company',
              base_url: 'https://model.example/v1',
              api_format: 'openai-responses',
              api_key: 'private',
            },
            model: {
              id: 'assistant',
              model_id: 'model',
              catalog_entry: { slug: 'custom' },
              interfaces: { 'openai-chat-completions': { model_id: 'chat-alias' } },
            },
          },
        ],
      }),
    }
    const resolveProxy = vi.fn().mockResolvedValue('http://localhost:8888')
    const runtime = createRuntime(
      {
        ...EXTERNAL_DSH,
        WEWORK_EXECUTOR_PATH: '/executor',
        WEGENT_APP_IPC_DEVICE_ID: 'test-device',
      },
      {
        createExecutor: () => executor,
        modelConfiguration: configuration as unknown as ModelConfigurationStore,
        prepareLocalModelProxy: async () => resolveProxy,
      }
    )
    try {
      await runtime.start()
      await vi.waitFor(() =>
        expect(executor.requests).toContain('runtime.runner.local_models.replace')
      )
      expect(request).toHaveBeenCalledWith('runtime.runner.local_models.replace', {
        models: [
          expect.objectContaining({
            provider: 'local-assistant',
            model_id: 'local-model:assistant',
            runtime: 'codex',
            modelConfig: expect.objectContaining({ api_key: 'private' }),
          }),
          expect.objectContaining({
            runtime: 'acp',
            model_id: 'local-model:assistant',
            modelConfig: expect.objectContaining({
              api_key: 'private',
              model_id: 'chat-alias',
              upstream_api_format: 'openai-chat-completions',
              proxy: { url: 'http://localhost:8888' },
            }),
          }),
        ],
      })
      expect(resolveProxy).toHaveBeenCalledWith('https://model.example/v1/chat/completions')
      configuration.runtime.mockResolvedValueOnce({ models: [] })
      await runtime.syncLocalModels()
      expect(request).toHaveBeenLastCalledWith('runtime.runner.local_models.replace', {
        models: [],
      })
      configuration.read.mockResolvedValueOnce({ providers: [], error: 'Invalid configuration' })
      await runtime.syncLocalModels()
      expect(request).toHaveBeenLastCalledWith('runtime.runner.local_models.replace', {
        models: [],
      })
    } finally {
      await runtime.stop()
    }
  })

  test('reapplies development configuration after each profile preparation', async () => {
    const sourceRoot = '/tmp/wework-development-plugin'
    const ensure = vi
      .spyOn(CoreDshPluginManager.prototype, 'ensureDevelopmentPlugin')
      .mockResolvedValue({
        name: 'development-plugin',
        displayName: 'Development',
        description: '',
        version: '1.0.0',
        sourceRoot,
      })
    const runtime = createRuntime({
      WEWORK_HARNESS_RUNTIME_ROOT: '/tmp/wework-harness-root',
      WEWORK_PLUGIN_DEVELOPMENT_ROOT: sourceRoot,
      WEGENT_APP_IPC_DEVICE_ID: 'test-device-id',
    })
    try {
      for (const generation of [1, 2]) {
        const started = generation === 1 ? runtime.start() : runtime.restartCoreDsh()
        await vi.waitFor(() => expect(prepareState.prepareCalls).toBe(generation))
        prepareState.resolveLaunch?.({
          command: 'node',
          entry: 'entry.js',
          args: [],
          cwd: '/tmp/wework-harness-root',
          dshHome: '/tmp/wework-harness-root/home',
          environment: {},
          profile: 'test',
          version: '0.0.0',
          sourceFingerprint: 'test',
        })
        await started
        expect(ensure).toHaveBeenCalledTimes(generation)
        expect(ensure).toHaveBeenLastCalledWith(sourceRoot)
        expect(runtime.state().ready).toBe(true)
      }
    } finally {
      await runtime.stop()
      ensure.mockRestore()
    }
  })

  test.each([false, true])(
    'isolates incompatible executor writes (release activation: %s)',
    async requireExecutor => {
      const createExecutor = vi.fn(() => new FakeExecutor())
      const runtime = createRuntime(
        {
          ...EXTERNAL_DSH,
          WEWORK_EXECUTOR_PATH: '/executor',
          WEGENT_APP_IPC_DEVICE_ID: 'test-device',
        },
        { createExecutor, requireExecutor }
      )
      vi.mocked(assertExecutorWorkbenchCompatibility).mockRejectedValueOnce(
        new Error('incompatible schema')
      )
      try {
        if (requireExecutor) {
          await expect(runtime.start()).rejects.toThrow('incompatible schema')
          expect(runtime.state().ready).toBe(false)
        } else {
          await runtime.start()
          expect(runtime.state()).toMatchObject({ ready: true, executorUnavailable: true })
          expect(createdOptions[0].env?.WEWORK_MANAGED_EXECUTOR_UNAVAILABLE).toBe('1')
          expect(createdOptions[0].probeUrls).not.toContain('http://127.0.0.1:1/wework/executor/v1')
          await expect(runtime.requestExecutor('runtime.tasks.list')).rejects.toThrow('unavailable')
        }
        expect(createExecutor).not.toHaveBeenCalled()
        if (!requireExecutor) {
          await runtime.restartCoreDsh()
          expect(runtime.state().executorConfigured).toBe(true)
          expect(runtime.state().executorUnavailable).toBeUndefined()
        }
      } finally {
        await runtime.stop()
      }
    }
  )

  test('starts and restarts without an offline Home migration gate', async () => {
    const createExecutor = vi.fn(() => new FakeExecutor())
    const runtime = createRuntime(
      { ...EXTERNAL_DSH, WEWORK_EXECUTOR_PATH: '/executor' },
      { createExecutor }
    )
    await runtime.start()
    expect(createExecutor).toHaveBeenCalledTimes(1)
    expect(runtime.state().ready).toBe(true)
    expect(migrateCodexProviderState).not.toHaveBeenCalled()
    await runtime.stop()
    await runtime.start()
    expect(createExecutor).toHaveBeenCalledTimes(2)
    expect(runtime.state().ready).toBe(true)
    expect(migrateCodexProviderState).not.toHaveBeenCalled()
    await runtime.stop()
  })

  test('migrates unmigrated legacy runtime-work index before starting executor, isolates failures, and aborts on stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-desktop-runtime-sqlite-'))
    const home = join(root, 'home')
    const events: string[] = []
    const lockRelease = vi.fn().mockResolvedValue(undefined)
    const acquireRuntimeWorkMigrationLock = vi.fn().mockResolvedValue({
      assertHeld: () => {},
      release: lockRelease,
    })
    try {
      await mkdir(join(home, 'runtime-work'), { recursive: true })
      await writeFile(join(home, 'runtime-work', 'index.json'), '{"tasks":{},"workspaces":{}}')

      const migrateRuntimeWorkStorage = vi.fn(async (executor: string, executorHome: string) => {
        events.push(`migrate:${executor}:${executorHome}`)
      })
      const createExecutor = vi.fn(() => {
        events.push('create-executor')
        return new FakeExecutor()
      })
      const runtime = createRuntime(
        {
          ...EXTERNAL_DSH,
          WEWORK_DESKTOP_DATA_SCHEMA: '3',
          WEGENT_EXECUTOR_HOME: home,
          WEWORK_EXECUTOR_PATH: join(root, 'wegent-executor'),
        },
        { createExecutor, migrateRuntimeWorkStorage, acquireRuntimeWorkMigrationLock }
      )
      await runtime.start()
      expect(events).toEqual([
        `migrate:${join(root, 'wegent-executor')}:${home}`,
        'create-executor',
      ])
      expect(runtime.state().ready).toBe(true)
      await runtime.stop()

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const failingMigrate = vi
          .fn()
          .mockRejectedValue(new Error('Runtime work storage upgrade is incomplete'))
        const fallbackRuntime = createRuntime(
          {
            ...EXTERNAL_DSH,
            WEWORK_DESKTOP_DATA_SCHEMA: '3',
            WEGENT_EXECUTOR_HOME: home,
            WEWORK_EXECUTOR_PATH: join(root, 'wegent-executor'),
          },
          {
            createExecutor,
            migrateRuntimeWorkStorage: failingMigrate,
            acquireRuntimeWorkMigrationLock,
          }
        )
        await fallbackRuntime.start()
        expect(failingMigrate).toHaveBeenCalledOnce()
        expect(fallbackRuntime.state().ready).toBe(true)
        expect(createExecutor).toHaveBeenCalledTimes(2)
        await fallbackRuntime.stop()
      } finally {
        warn.mockRestore()
      }

      const migrationEntered = deferred<void>()
      const releaseMigration = deferred<void>()
      let observedAborted = false
      const abortableRuntime = createRuntime(
        {
          ...EXTERNAL_DSH,
          WEWORK_DESKTOP_DATA_SCHEMA: '3',
          WEGENT_EXECUTOR_HOME: home,
          WEWORK_EXECUTOR_PATH: join(root, 'wegent-executor'),
        },
        {
          createExecutor,
          acquireRuntimeWorkMigrationLock,
          migrateRuntimeWorkStorage: async (_executor, _executorHome, signal) => {
            migrationEntered.resolve()
            signal?.addEventListener('abort', () => {
              observedAborted = true
            })
            await releaseMigration.promise
          },
        }
      )
      const starting = abortableRuntime.start()
      await migrationEntered.promise
      let stopResolved = false
      const stopping = abortableRuntime.stop().then(() => {
        stopResolved = true
      })
      await flush()
      expect(observedAborted).toBe(true)
      expect(stopResolved).toBe(false)
      releaseMigration.resolve()
      await Promise.all([starting, stopping])
      expect(stopResolved).toBe(true)

      const slowMigrationEntered = deferred<void>()
      const releaseSlowMigration = deferred<void>()
      const deferredEvents: string[] = []
      const deferredCreateExecutor = vi.fn((options: ManagedExecutorRuntimeOptions) => {
        deferredEvents.push(`create-executor:${options.endpoint ?? ''}:${options.token ?? ''}`)
        return new FakeExecutor()
      })
      const warnDeferred = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errorDeferred = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const coreCountBeforeDeferred = created.length
        const onDeferredExecutorReady = vi.fn()
        const deferredRuntime = createRuntime(
          {
            ...EXTERNAL_DSH,
            WEWORK_DESKTOP_DATA_SCHEMA: '3',
            WEGENT_EXECUTOR_HOME: home,
            WEWORK_EXECUTOR_PATH: join(root, 'wegent-executor'),
          },
          {
            requireExecutor: true,
            createExecutor: deferredCreateExecutor,
            acquireRuntimeWorkMigrationLock,
            assertRuntimeWorkHomeIdle: vi.fn().mockResolvedValue(undefined),
            startupMigrationWaitMs: 30,
            onDeferredExecutorReady,
            migrateRuntimeWorkStorage: async () => {
              deferredEvents.push('migrate-start')
              slowMigrationEntered.resolve()
              await releaseSlowMigration.promise
              deferredEvents.push('migrate-end')
            },
          }
        )
        await deferredRuntime.start()
        await slowMigrationEntered.promise
        // Workbench opens within budget even for pending activations, with pre-reserved deferred endpoint.
        expect(deferredRuntime.state().ready).toBe(true)
        expect(deferredRuntime.state().executorUnavailable).toBe(true)
        expect(deferredCreateExecutor).not.toHaveBeenCalled()
        expect(onDeferredExecutorReady).not.toHaveBeenCalled()
        expect(created).toHaveLength(coreCountBeforeDeferred + 1)
        const deferredDsh = created.at(-1)!
        const deferredDshEnv = createdOptions.at(-1)?.env
        expect(deferredDshEnv?.WEWORK_MANAGED_EXECUTOR_DEFERRED).toBe('1')
        expect(deferredDshEnv?.WEWORK_MANAGED_EXECUTOR_UNAVAILABLE).toBeUndefined()
        expect(deferredDshEnv?.WEWORK_EXECUTOR_ENDPOINT).toBeTruthy()
        expect(deferredDshEnv?.WEWORK_EXECUTOR_TOKEN).toBeTruthy()

        releaseSlowMigration.resolve()
        await vi.waitFor(() => {
          expect(onDeferredExecutorReady).toHaveBeenCalledOnce()
          expect(deferredCreateExecutor).toHaveBeenCalledOnce()
          expect(deferredRuntime.state().executorUnavailable).toBeUndefined()
        })
        // Hot attach starts only the Executor on the pre-allocated endpoint without restarting Core DSH.
        expect(created).toHaveLength(coreCountBeforeDeferred + 1)
        expect(deferredDsh.stopCalls).toBe(0)
        expect(deferredEvents).toEqual([
          'migrate-start',
          'migrate-end',
          `create-executor:${deferredDshEnv?.WEWORK_EXECUTOR_ENDPOINT}:${deferredDshEnv?.WEWORK_EXECUTOR_TOKEN}`,
        ])
        await deferredRuntime.stop()

        // Lock contention must never start a competing legacy-JSON Executor.
        const contendedCreateExecutor = vi.fn(() => new FakeExecutor())
        const contendedRuntime = createRuntime(
          {
            ...EXTERNAL_DSH,
            WEWORK_DESKTOP_DATA_SCHEMA: '3',
            WEGENT_EXECUTOR_HOME: home,
            WEWORK_EXECUTOR_PATH: join(root, 'wegent-executor'),
          },
          {
            createExecutor: contendedCreateExecutor,
            acquireRuntimeWorkMigrationLock: vi
              .fn()
              .mockRejectedValue(new Error('Workbench Home migration lock unavailable')),
          }
        )
        await contendedRuntime.start()
        expect(contendedRuntime.state().ready).toBe(true)
        expect(contendedRuntime.state().executorUnavailable).toBe(true)
        expect(contendedCreateExecutor).not.toHaveBeenCalled()
        await contendedRuntime.stop()
      } finally {
        warnDeferred.mockRestore()
        errorDeferred.mockRestore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a restart continuation cannot publish a runtime after shutdown', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()
    expect(created).toHaveLength(1)
    expect(runtime.state().ready).toBe(true)

    const previous = created[0]
    previous.stopHang = deferred()
    const restart = runtime.restartCoreDsh()
    await flush()

    await runtime.stop()
    expect(runtime.state().ready).toBe(false)

    previous.stopHang.resolve()
    await restart

    expect(created).toHaveLength(1)
    expect(created[0]).toBe(previous)
    expect(runtime.state().coreDshUrl).toBeNull()
  })

  test('concurrent start calls share one startup operation', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    nextStartHang = deferred()

    const first = runtime.start()
    await vi.waitFor(() => expect(created).toHaveLength(1))
    const second = runtime.start()

    expect(second).toBe(first)
    expect(created).toHaveLength(1)
    expect(created[0].startCalls).toBe(1)

    nextStartHang.resolve()
    await Promise.all([first, second])

    expect(created).toHaveLength(1)
    expect(runtime.state().ready).toBe(true)
  })

  test('keeps an unfinished stop single-flight across repeated shutdown calls', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()
    const previous = created[0]
    previous.stopHang = deferred()
    let secondResolved = false
    try {
      const first = runtime.stop()
      await flush()
      expect(previous.stopCalls).toBe(1)

      const second = runtime.stop()
      expect(second).toBe(first)
      void second.then(() => {
        secondResolved = true
      })
      await flush()
      expect(previous.stopCalls).toBe(1)
      expect(secondResolved).toBe(false)
      expect(runtime.state().ready).toBe(false)

      previous.stopHang.resolve()
      await Promise.all([first, second])
      expect(previous.stopCalls).toBe(1)
      expect(secondResolved).toBe(true)

      const settledRetry = runtime.stop()
      expect(settledRetry).not.toBe(first)
      await settledRetry
      expect(previous.stopCalls).toBe(1)
    } finally {
      previous.stopHang?.resolve()
    }
  })

  test('passes the explicit verification identity to Core DSH and its managed executor', async () => {
    const createExecutor = vi.fn(() => new FakeExecutor())
    const runtime = createRuntime(
      {
        ...EXTERNAL_DSH,
        DEVICE_ID: 'stable-desktop-device',
        WEGENT_APP_IPC_DEVICE_ID: 'stable-desktop-device',
        WEGENT_EXECUTOR_HOME: '/tmp/explicit-verification-home',
        WEWORK_EXECUTOR_PATH: '/executor',
      },
      { createExecutor }
    )

    await runtime.start()

    expect(createdOptions).toHaveLength(1)
    expect(createdOptions[0].env?.WEGENT_APP_IPC_DEVICE_ID).toBe('stable-desktop-device')
    expect(createExecutor).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        deviceId: 'stable-desktop-device',
        environment: expect.objectContaining({
          WEGENT_EXECUTOR_HOME: '/tmp/explicit-verification-home',
          WEGENT_APP_IPC_DEVICE_ID: 'stable-desktop-device',
        }),
      })
    )
  })

  test('an old-generation start cannot clear a new-generation start', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    const oldStartHang = deferred<void>()
    nextStartHang = oldStartHang
    const oldStart = runtime.start()
    await vi.waitFor(() => expect(created).toHaveLength(1))

    await runtime.stop()
    const newStartHang = deferred<void>()
    nextStartHang = newStartHang
    const newStart = runtime.start()
    await vi.waitFor(() => expect(created).toHaveLength(2))

    oldStartHang.resolve()
    await oldStart

    const inflight = runtime.start()
    expect(inflight).toBe(newStart)

    newStartHang.resolve()
    await Promise.all([newStart, inflight])

    expect(created).toHaveLength(2)
    expect(runtime.state().ready).toBe(true)
  })

  test('concurrent restart calls share one replacement operation', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()
    expect(created).toHaveLength(1)

    const previous = created[0]
    previous.stopHang = deferred()
    const first = runtime.restartCoreDsh()
    const second = runtime.restartCoreDsh()
    expect(second).toBe(first)

    previous.stopHang.resolve()
    await Promise.all([first, second])

    expect(previous.stopCalls).toBe(1)
    expect(created).toHaveLength(2)
    expect(created[1].startCalls).toBe(1)
    expect(runtime.state().ready).toBe(true)
    expect(runtime.state().coreDshUrl).not.toBeNull()
  })

  test('an old-generation restart cannot absorb or clear a new-generation restart', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()
    const a = created[0]
    a.stopHang = deferred()
    const oldRestart = runtime.restartCoreDsh()
    await flush()

    await runtime.stop()
    await runtime.start()
    const b = created[1]
    b.stopHang = deferred()
    const newRestart = runtime.restartCoreDsh()
    expect(newRestart).not.toBe(oldRestart)

    a.stopHang.resolve()
    await oldRestart

    const inflight = runtime.restartCoreDsh()
    expect(inflight).toBe(newRestart)

    b.stopHang.resolve()
    await Promise.all([newRestart, inflight])

    expect(a.stopCalls).toBe(1)
    expect(b.stopCalls).toBe(1)
    expect(created).toHaveLength(3)
    expect(created[2].startCalls).toBe(1)
    expect(runtime.state().ready).toBe(true)
    expect(runtime.state().coreDshUrl).not.toBeNull()
  })

  test('shutdown prevents pending startup preparation from publishing a runtime', async () => {
    const runtime = createRuntime({ WEWORK_HARNESS_RUNTIME_ROOT: '/tmp/wework-harness-root' })
    const start = runtime.start()
    await vi.waitFor(() => expect(prepareState.prepareCalls).toBe(1))

    await runtime.stop()
    prepareState.resolveLaunch?.({
      command: 'node',
      entry: 'entry.js',
      args: [],
      cwd: '/tmp/wework-harness-root',
      dshHome: '/tmp/wework-harness-root/home',
      environment: {},
      profile: 'test',
      version: '0.0.0',
      sourceFingerprint: 'test',
    })
    await start

    expect(created).toHaveLength(0)
    expect(runtime.state().coreDshUrl).toBeNull()
    expect(runtime.state().ready).toBe(false)
  })

  test('prepares Core DSH in parallel but allocates its port after executor startup', async () => {
    const executor = new FakeExecutor()
    executor.startHang = deferred()
    nextStartHang = deferred()
    deviceIdentityState.pending = true
    const startupSteps: string[] = []
    const runtime = createRuntime(
      {
        DEVICE_NAME: 'test-device',
        WEGENT_APP_IPC_DEVICE_ID: 'test-device-id',
        WEWORK_EXECUTOR_PATH: '/executor',
        WEWORK_HARNESS_RUNTIME_ROOT: '/tmp/wework-harness-root',
      },
      {
        createExecutor: () => executor,
        onStartupStep: (step, status) => startupSteps.push(`${step}:${status}`),
      }
    )

    const start = runtime.start()
    await flush()
    expect(prepareState.prepareCalls).toBe(1)
    expect(executor.startCalls).toBe(0)
    expect(startupSteps).toContain('core-dsh-prepare:started')

    deviceIdentityState.resolve?.('test-device-id')
    await vi.waitFor(() => expect(executor.startCalls).toBe(1))
    expect(created).toHaveLength(0)
    expect(runtime.state().ready).toBe(false)
    expect(startupSteps).not.toContain('core-dsh-process-start:started')

    prepareState.resolveLaunch?.({
      command: 'node',
      entry: 'entry.js',
      args: [],
      cwd: '/tmp/wework-harness-root',
      dshHome: '/tmp/wework-harness-root/home',
      environment: {},
      profile: 'test',
      version: '0.0.0',
      sourceFingerprint: 'test',
    })
    await flush()
    expect(created).toHaveLength(0)

    executor.startHang.resolve()
    await vi.waitFor(() => expect(created).toHaveLength(1))
    expect(created[0].startCalls).toBe(1)
    expect(startupSteps.indexOf('core-dsh-prepare:started')).toBeLessThan(
      startupSteps.indexOf('executor-start:completed')
    )
    expect(startupSteps.indexOf('executor-start:completed')).toBeLessThan(
      startupSteps.indexOf('core-dsh-process-start:started')
    )
    expect(executor.requests).toEqual([])

    nextStartHang.resolve()
    await start

    expect(runtime.state().ready).toBe(true)
  })

  test('negative: normal start reaches ready and stop tears everything down', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()

    expect(runtime.state().ready).toBe(true)
    expect(runtime.state().coreDshUrl).not.toBeNull()
    expect(created).toHaveLength(1)
    expect(created[0].startCalls).toBe(1)

    await runtime.stop()

    expect(runtime.state().ready).toBe(false)
    expect(runtime.state().coreDshUrl).toBeNull()
    expect(created[0].stopCalls).toBe(1)
  })

  test('negative: a normal single restart replaces the core runtime', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()

    await runtime.restartCoreDsh()

    expect(created).toHaveLength(2)
    expect(created[0].stopCalls).toBe(1)
    expect(created[1].startCalls).toBe(1)
    expect(runtime.state().ready).toBe(true)
  })

  test('negative: a stale restart failure does not clear a newer runtime', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await runtime.start()

    const previous = created[0]
    previous.stopHang = deferred()
    const restart = runtime.restartCoreDsh()
    await flush()

    await runtime.stop()
    await runtime.start()
    expect(created).toHaveLength(2)

    previous.stopHang.resolve()
    await restart

    expect(created).toHaveLength(2)
    expect(runtime.state().ready).toBe(true)
  })

  test('negative: workbench open is rejected outside the started lifecycle', async () => {
    const runtime = createRuntime(EXTERNAL_DSH)
    await expect(
      runtime.openWorkbenchRuntime({
        tabId: 'tab-1',
        url: 'http://127.0.0.1:1/',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      })
    ).rejects.toThrow('Core desktop runtime is not ready')

    await runtime.start()
    await runtime.stop()
    await expect(
      runtime.openWorkbenchRuntime({
        tabId: 'tab-2',
        url: 'http://127.0.0.1:1/',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      })
    ).rejects.toThrow('Core desktop runtime is not ready')
  })
})

describe('DesktopRuntime.openWorkbenchRuntime', () => {
  test('creates a distinct owner-scoped host pipe for each workbench tab', async () => {
    const options: unknown[] = []
    const corePipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'core' }) }
    const firstPipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'first' }) }
    const secondPipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'second' }) }
    const createWorkbenchHostPipe = vi
      .fn()
      .mockReturnValueOnce({ hostPipe: firstPipe, principal: '@wegent/dsh-workbench' })
      .mockReturnValueOnce({ hostPipe: secondPipe, principal: '@wegent/dsh-workbench' })
    const runtime = new DesktopRuntime({
      applicationId: 'io.wecode.wework',
      environment: {},
      dataDirectory: '/data',
      logDirectory: '/logs',
      hostPipe: corePipe as never,
      createWorkbenchHostPipe,
    })
    // @ts-expect-error – inject a fake workbench factory for testing
    runtime.workbench = {
      get: () => null,
      open: (launch: unknown) => {
        options.push(launch)
        const currentLaunch = options.at(-1) as { tabId: string; url: string }
        return Promise.resolve({
          tabId: currentLaunch.tabId,
          url: currentLaunch.url,
          pid: 401,
        })
      },
    }
    // @ts-expect-error – bypass the ready check
    runtime.started = true

    const snapshot = await runtime.openWorkbenchRuntime({
      tabId: 'tab-1',
      url: 'http://127.0.0.1:4401',
      command: '/runtime/dsh',
      environment: { WEWORK_DSH_BROWSER_AUTH: '1' },
    })
    await runtime.openWorkbenchRuntime({
      tabId: 'tab-2',
      url: 'http://127.0.0.1:4402',
      command: '/runtime/dsh',
      environment: { WEWORK_DSH_BROWSER_AUTH: '1' },
    })

    expect(snapshot).toEqual({
      tabId: 'tab-1',
      url: 'http://127.0.0.1:4401',
      pid: 401,
    })
    expect(createWorkbenchHostPipe).toHaveBeenNthCalledWith(1, 'tab-1')
    expect(createWorkbenchHostPipe).toHaveBeenNthCalledWith(2, 'tab-2')
    expect(options[0]).toMatchObject({
      hostPipe: firstPipe,
      hostPrincipal: '@wegent/dsh-workbench',
    })
    expect(options[1]).toMatchObject({
      hostPipe: secondPipe,
      hostPrincipal: '@wegent/dsh-workbench',
    })
  })

  test('does not inject host pipe when a workbench host pipe factory is not configured', async () => {
    const options: unknown[] = []
    const hostPipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'core' }) }
    const runtime = new DesktopRuntime({
      applicationId: 'io.wecode.wework',
      environment: {},
      dataDirectory: '/data',
      logDirectory: '/logs',
      hostPipe: hostPipe as never,
    })
    // @ts-expect-error – inject a fake workbench factory for testing
    runtime.workbench = {
      get: () => null,
      open: (launch: unknown) => {
        options.push(launch)
        return Promise.resolve({
          tabId: 'tab-2',
          url: 'http://127.0.0.1:4402',
          pid: 402,
        })
      },
    }
    // @ts-expect-error – bypass the ready check
    runtime.started = true

    await runtime.openWorkbenchRuntime({
      tabId: 'tab-2',
      url: 'http://127.0.0.1:4402',
      command: '/runtime/dsh',
    })

    expect(options[0]).toMatchObject({
      tabId: 'tab-2',
      url: 'http://127.0.0.1:4402',
    })
    expect(options[0]).not.toHaveProperty('hostPipe')
    expect(options[0]).not.toHaveProperty('hostPrincipal')
  })

  test('never provisions a host pipe for an unauthenticated legacy launch', async () => {
    const createWorkbenchHostPipe = vi.fn()
    const runtime = new DesktopRuntime({
      applicationId: 'io.wecode.wework',
      environment: {},
      dataDirectory: '/data',
      logDirectory: '/logs',
      hostPipe: {} as never,
      createWorkbenchHostPipe,
    })
    const open = vi.fn(async (launch: { tabId: string; url: string }) => ({
      tabId: launch.tabId,
      url: launch.url,
      pid: 404,
    }))
    // @ts-expect-error – inject a fake workbench factory for testing
    runtime.workbench = { get: () => null, open }
    // @ts-expect-error – bypass the ready check
    runtime.started = true
    await runtime.openWorkbenchRuntime({
      tabId: 'legacy',
      url: 'http://127.0.0.1:4404',
      command: '/runtime/dsh',
      environment: { WEWORK_DSH_BROWSER_AUTH: 'legacy' },
    })
    expect(createWorkbenchHostPipe).not.toHaveBeenCalled()
    expect(open.mock.calls[0][0]).not.toHaveProperty('hostPipe')
    expect(open.mock.calls[0][0]).not.toHaveProperty('hostPrincipal')
  })

  test('preserves explicit host pipe from the launch', async () => {
    const options: unknown[] = []
    const corePipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'core' }) }
    const scopedPipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'scoped' }) }
    const explicitPipe = { environment: () => ({ WEWORK_ELECTRON_HOST_TOKEN: 'explicit' }) }
    const runtime = new DesktopRuntime({
      applicationId: 'io.wecode.wework',
      environment: {},
      dataDirectory: '/data',
      logDirectory: '/logs',
      hostPipe: corePipe as never,
      createWorkbenchHostPipe: () => ({
        hostPipe: scopedPipe as never,
        principal: '@wegent/dsh-workbench',
      }),
    })
    // @ts-expect-error – inject a fake workbench factory for testing
    runtime.workbench = {
      get: () => null,
      open: (launch: unknown) => {
        options.push(launch)
        return Promise.resolve({
          tabId: 'tab-3',
          url: 'http://127.0.0.1:4403',
          pid: 403,
        })
      },
    }
    // @ts-expect-error – bypass the ready check
    runtime.started = true

    await runtime.openWorkbenchRuntime({
      tabId: 'tab-3',
      url: 'http://127.0.0.1:4403',
      command: '/runtime/dsh',
      hostPipe: explicitPipe as never,
      hostPrincipal: '@wegent/explicit-principal',
    })

    expect(options[0]).toMatchObject({
      hostPipe: explicitPipe,
      hostPrincipal: '@wegent/explicit-principal',
    })
  })

  test('clears startup plugin isolation when a plugin is re-enabled and omits disabled patch on restart', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'wework-desktop-runtime-isolation-'))
    try {
      const dataDirectory = join(temp, 'data')
      const dshHome = join(dataDirectory, 'dsh-core')
      const profileRoot = join(dshHome, 'profiles', 'wework-core')
      const runtimeRoot = join(temp, 'runtime')
      const pluginRoot = join(profileRoot, 'node_modules', 'dsh-alpha')
      await mkdir(pluginRoot, { recursive: true })
      await mkdir(runtimeRoot, { recursive: true })
      await writeFile(join(runtimeRoot, 'dsh.js'), 'process.exit(0)\n')
      await writeFile(
        join(profileRoot, 'package.json'),
        JSON.stringify({
          dependencies: { 'dsh-alpha': '1.0.0' },
          dsh: { profile: { bundles: ['dsh-alpha'] } },
        })
      )
      await writeFile(
        join(pluginRoot, 'package.json'),
        JSON.stringify({
          name: 'dsh-alpha',
          version: '1.0.0',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        })
      )
      await writeFile(
        join(pluginRoot, 'cordis.patch.yml'),
        '- insert:\n  - id: alpha-main\n    name: dsh-alpha\n'
      )

      const runtime = createRuntime(
        { PATH: process.env.PATH ?? '', WEWORK_HARNESS_RUNTIME_ROOT: runtimeRoot },
        {
          dataDirectory,
          logDirectory: join(temp, 'logs'),
          createExecutor: () => new FakeExecutor(),
        }
      )
      const prepared = {
        command: process.execPath,
        entry: join(runtimeRoot, 'dsh.js'),
        cwd: runtimeRoot,
        dshHome,
        environment: { ...process.env, DSH_HOME: dshHome },
        profile: 'wework-core',
        version: '0.2.0-rc.2',
        sourceFingerprint: 'a'.repeat(64),
        managedPackages: new Set<string>(),
      }

      const startPromise = runtime.start()
      await vi.waitFor(() => expect(prepareState.resolveLaunch).not.toBeNull())
      prepareState.resolveLaunch!(prepared)
      prepareState.resolveLaunch = null
      await startPromise
      expect(createdOptions.at(-1)?.args).not.toContain('--patch')

      await expect(runtime.isolateFailedStartupPlugin('dsh-alpha')).resolves.toBe(true)
      const isolatedRestart = runtime.restartCoreDsh()
      await vi.waitFor(() => expect(prepareState.resolveLaunch).not.toBeNull())
      prepareState.resolveLaunch!(prepared)
      prepareState.resolveLaunch = null
      await isolatedRestart

      const overridePath = join(dshHome, 'wework-startup-plugin-overrides.json')
      expect(createdOptions.at(-1)?.args).toContain('--patch')
      expect(createdOptions.at(-1)?.args).toContain(overridePath)
      expect(JSON.parse(await readFile(overridePath, 'utf8'))).toEqual([
        { id: 'alpha-main', name: 'dsh-alpha', disabled: true },
      ])

      const plugins = await runtime.setCoreDshPluginEnabled('dsh-alpha', true)
      expect(plugins.find(item => item.name === 'dsh-alpha')?.loadFailed).toBeUndefined()

      const recoveredRestart = runtime.restartCoreDsh()
      await vi.waitFor(() => expect(prepareState.resolveLaunch).not.toBeNull())
      prepareState.resolveLaunch!(prepared)
      prepareState.resolveLaunch = null
      await recoveredRestart

      expect(createdOptions.at(-1)?.args).not.toContain('--patch')
      await expect(access(overridePath)).rejects.toMatchObject({ code: 'ENOENT' })
      await runtime.stop()
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })
})

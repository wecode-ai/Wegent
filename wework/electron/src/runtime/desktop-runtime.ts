import { assertExecutorWorkbenchCompatibility } from './workbench-executor-schema.js'
import { ensureStartupRuntimeWorkStorageMigrated } from './runtime-work-storage-upgrade.js'
import type { WorkbenchMigrationLockAdapter } from './workbench-migration-lock.js'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostPipeServer } from '../host/host-pipe.js'
import {
  createCoreDshLaunch,
  prepareCoreDshRuntime,
  type PreparedCoreDshRuntime,
} from './core-dsh-runtime.js'
import { resolveDesktopDeviceId } from './desktop-device-id.js'
import { resolveDesktopDeviceName } from './desktop-device-name.js'
import {
  CoreDshPluginManager,
  type CoreDshPackageIdentity,
  type CoreDshDevelopmentPlugin,
  type CoreDshPlugin,
  type CoreDshPluginInstallRequest,
  type StartupPluginEntry,
} from './core-dsh-plugin-manager.js'
import { DshRuntime, type DshRuntimeOptions } from './dsh-runtime.js'
import {
  createExecutorEndpointConfig,
  ManagedExecutorRuntime,
  type ExecutorEndpointConfig,
  type ManagedExecutorRuntimeOptions,
} from './managed-executor-runtime.js'
import { managedMcpExecutorEnvironment } from './managed-mcp-environment.js'
import {
  WorkbenchRuntimeManager,
  type WorkbenchRuntimeLaunch,
  type WorkbenchRuntimeSnapshot,
} from './workbench-runtime.js'
import { applyWorkbenchModeToCorePlugins, type WorkbenchMode } from './workbench-mode.js'
import { recordReleaseDiagnostic } from './release-diagnostics.js'
import { atomicReleaseWrite } from './release-store.js'
import type { ModelConfigurationStore } from '../host/model-configuration-store.js'
import { modelInterfaceRunnerModels } from '../host/model-interface-runtime.js'

const CORE_APP_PATH = '/'
const CORE_DSH_START_TIMEOUT_MS = 120_000
const DEFAULT_STARTUP_MIGRATION_WAIT_MS = 8_000

class StartupMigrationPendingError extends Error {
  constructor() {
    super('Runtime work startup migration is still in progress')
    this.name = 'StartupMigrationPendingError'
  }
}

class StartupMigrationLockUnavailableError extends Error {
  constructor() {
    super('Runtime work startup migration lock is unavailable')
    this.name = 'StartupMigrationLockUnavailableError'
  }
}

function waitWithinBudget<T>(
  promise: Promise<T>,
  budgetMs: number
): Promise<{ settled: true; value: T } | { settled: false }> {
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolve({ settled: false })
    }, budgetMs)
    timer.unref()
    promise.then(
      value => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ settled: true, value })
      },
      error => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export interface DesktopRuntimeOptions {
  applicationId: string
  managedMcpNode?: string
  environment: NodeJS.ProcessEnv
  requireExecutor?: boolean
  dataDirectory: string
  logDirectory: string
  hostPipe: HostPipeServer
  modelConfiguration?: ModelConfigurationStore
  prepareLocalModelProxy?: () => Promise<(url: string) => Promise<string | null>>
  readWorkbenchMode?: () => Promise<WorkbenchMode>
  confirmPluginInstall?: (request: CoreDshPluginInstallRequest) => Promise<boolean>
  createWorkbenchHostPipe?: (tabId: string) => {
    hostPipe: HostPipeServer
    principal: string
  }
  workbenchSettings?: ManagedExecutorRuntimeOptions['workbenchSettings']
  onExecutorEvent?: (event: string, payload: Record<string, unknown>) => void
  onExecutorRestarted?: () => void
  createCoreDsh?: (options: DshRuntimeOptions) => CoreDshHandle
  createExecutor?: (options: ManagedExecutorRuntimeOptions) => ManagedExecutorHandle
  migrateRuntimeWorkStorage?: (
    executor: string,
    executorHome: string,
    signal?: AbortSignal
  ) => Promise<void>
  acquireRuntimeWorkMigrationLock?: WorkbenchMigrationLockAdapter
  assertRuntimeWorkHomeIdle?: (executorHome: string, signal?: AbortSignal) => Promise<void>
  startupMigrationWaitMs?: number
  onDeferredExecutorReady?: () => void
  onStartupStep?: (
    step: string,
    status: 'started' | 'completed' | 'failed',
    details?: Record<string, unknown>
  ) => void
}

export interface CoreDshHandle {
  start(timeoutMs?: number): Promise<void>
  stop(): Promise<void>
  url(): string
  pid(): number | null
}

export interface ManagedExecutorHandle {
  start(): Promise<void>
  stop(): Promise<void>
  environment(): NodeJS.ProcessEnv
  request<Result>(method: string, params?: Record<string, unknown>): Promise<Result>
  createScopedPersonalTask(
    accountScope: string,
    createParams: Record<string, unknown>
  ): Promise<unknown>
  respondToScopedPersonalApproval(
    accountScope: string,
    params: Record<string, unknown>
  ): Promise<unknown>
  sendScopedPersonalMessage(
    accountScope: string,
    sendParams: Record<string, unknown>
  ): Promise<unknown>
  invalidatePortableAccount(): Promise<unknown>
  readScopedPortableFeed(accountScope: string, params: Record<string, unknown>): Promise<unknown>
  pid(): number | null
}

interface PreparedCoreDshLaunch {
  plugins: CoreDshPluginManager | null
  runtimeOptions: DshRuntimeOptions
}

interface PreparedCoreDsh {
  plugins: CoreDshPluginManager | null
  runtime: CoreDshHandle
}

export interface DesktopRuntimeState {
  coreDshUrl: string | null
  executorConfigured: boolean
  executorUnavailable?: boolean
  workbenchRuntimeCount: number
  ready: boolean
}

export interface DesktopRuntimeDiagnostics {
  coreDshPid: number | null
  developmentPlugin: CoreDshDevelopmentPlugin | null
  executorPid: number | null
  workbenchRuntimes: WorkbenchRuntimeSnapshot[]
}

export class DesktopRuntime {
  private executor: ManagedExecutorHandle | null = null
  private executorUnavailable = false
  private executorDeferred = false
  private deferredExecutorEndpoint: ExecutorEndpointConfig | null = null
  private deferredAttachOperation: Promise<void> | null = null
  private startupMigrationAbort: AbortController | null = null
  private startupMigrationDone: { generation: number; promise: Promise<unknown> } | null = null
  private startupMigrationSettledGeneration: number | null = null
  private deferredMigrationRecoveryAttached = false
  private deferredMigrationCompleted = false
  private coreDsh: CoreDshHandle | null = null
  private desktopDeviceId: Promise<string> | null = null
  private coreDshPlugins: CoreDshPluginManager | null = null
  private readonly failedCorePlugins = new Set<string>()
  private readonly startupPluginOverrides = new Map<string, StartupPluginEntry[]>()
  private developmentPlugin: CoreDshDevelopmentPlugin | null = null
  private readonly workbench = new WorkbenchRuntimeManager()
  private started = false
  private lifecycleGeneration = 0
  private startOperation: { generation: number; promise: Promise<void> } | null = null
  private restartOperation: { generation: number; promise: Promise<void> } | null = null
  private stopOperation: Promise<void> | null = null
  private localModelSync: Promise<void> = Promise.resolve()

  constructor(private readonly options: DesktopRuntimeOptions) {}

  start(): Promise<void> {
    if (this.started) return Promise.resolve()
    const generation = this.lifecycleGeneration
    const current = this.startOperation
    if (current?.generation === generation) return current.promise
    const promise = this.performStart(generation).finally(() => {
      if (this.startOperation?.promise === promise) this.startOperation = null
    })
    this.startOperation = { generation, promise }
    return promise
  }

  private async performStart(generation: number): Promise<void> {
    try {
      const executorReady = this.startExecutor(generation)
      const coreDshPreparation = this.prepareCoreDshLaunch()
      const [launch, initialExecutor] = await Promise.all([coreDshPreparation, executorReady])
      if (this.lifecycleGeneration !== generation || !launch) return
      let executor = initialExecutor
      if (!executor && this.executorUnavailable && this.deferredMigrationCompleted) {
        this.deferredMigrationCompleted = false
        executor = await this.startExecutor(generation)
        if (this.lifecycleGeneration !== generation) return
      }
      const preparedCoreDsh = this.createPreparedCoreDsh(launch, executor)
      await this.startPreparedCoreDsh(preparedCoreDsh, generation)
      if (this.lifecycleGeneration !== generation) return
      this.started = true
      if (this.deferredMigrationCompleted && this.executorDeferred) {
        this.deferredMigrationCompleted = false
        void this.attachDeferredExecutor(generation)
      }
    } catch (error) {
      if (this.lifecycleGeneration === generation) {
        await this.stop().catch(stopError => {
          console.warn('[DesktopRuntime] Failed to stop after startup error', stopError)
        })
      }
      throw error
    }
  }

  state(): DesktopRuntimeState {
    return {
      coreDshUrl: this.coreDsh ? this.coreDshUrl() : null,
      executorConfigured: this.executor !== null,
      ...(this.executorUnavailable ? { executorUnavailable: true } : {}),
      workbenchRuntimeCount: this.workbench.list().length,
      ready: this.started && this.coreDsh !== null,
    }
  }

  coreDshUrl(): string {
    return new URL(CORE_APP_PATH, this.coreDshOrigin()).toString()
  }

  coreDshOrigin(): string {
    const url = this.coreDsh?.url()
    if (!url) throw new Error('Core DSH runtime is unavailable')
    return new URL('/', url).toString()
  }

  diagnostics(): DesktopRuntimeDiagnostics {
    return {
      coreDshPid: this.coreDsh?.pid() ?? null,
      developmentPlugin: this.developmentPlugin,
      executorPid: this.executor?.pid() ?? null,
      workbenchRuntimes: this.workbench.list(),
    }
  }

  requestExecutor<Result>(method: string, params: Record<string, unknown> = {}): Promise<Result> {
    if (!this.executor || this.executorUnavailable) {
      return Promise.reject(new Error('Managed executor is unavailable'))
    }
    return this.executor.request<Result>(method, params)
  }

  createScopedPersonalTask(accountScope: string, createParams: Record<string, unknown>) {
    if (!this.executor) {
      return Promise.reject(new Error('Managed executor is unavailable'))
    }
    return this.executor.createScopedPersonalTask(accountScope, createParams)
  }

  respondToScopedPersonalApproval(accountScope: string, params: Record<string, unknown>) {
    if (!this.executor) {
      return Promise.reject(new Error('Managed executor is unavailable'))
    }
    return this.executor.respondToScopedPersonalApproval(accountScope, params)
  }

  sendScopedPersonalMessage(accountScope: string, sendParams: Record<string, unknown>) {
    if (!this.executor) {
      return Promise.reject(new Error('Managed executor is unavailable'))
    }
    return this.executor.sendScopedPersonalMessage(accountScope, sendParams)
  }

  async invalidatePortableAccount(): Promise<void> {
    await this.executor?.invalidatePortableAccount()
  }

  readScopedPortableFeed(accountScope: string, params: Record<string, unknown>) {
    if (!this.executor) {
      return Promise.reject(new Error('Managed executor is unavailable'))
    }
    return this.executor.readScopedPortableFeed(accountScope, params)
  }

  /** Rebuild the Executor's in-memory view from the native model configuration owner. */
  async syncLocalModels(): Promise<void> {
    const store = this.options.modelConfiguration
    const executor = this.executor
    const generation = this.lifecycleGeneration
    if (!store || !executor || this.executorUnavailable) return
    const current = () =>
      this.lifecycleGeneration === generation &&
      this.executor === executor &&
      !this.executorUnavailable
    const sync = this.localModelSync
      .catch(() => {})
      .then(async () => {
        if (!current()) return
        const snapshot = await store.read()
        if (!current()) return
        const runtime = snapshot.error
          ? null
          : await store.runtime(undefined, { includeUnavailableOwners: true })
        if (!current()) return
        const codex = runtime ? modelInterfaceRunnerModels(runtime.models, runtime.connections) : []
        const antigravity = runtime
          ? modelInterfaceRunnerModels(runtime.models, runtime.connections, 'acp')
          : []
        const models = [...codex, ...(await this.applyLocalModelProxy(antigravity))]
        if (current()) await executor.request('runtime.runner.local_models.replace', { models })
      })
    this.localModelSync = sync
    await sync
  }

  private async applyLocalModelProxy(models: ReturnType<typeof modelInterfaceRunnerModels>) {
    if (!models.length || !this.options.prepareLocalModelProxy) return models
    try {
      const resolve = await this.options.prepareLocalModelProxy()
      const decisions = new Map<string, Promise<string | null>>()
      const results = await Promise.allSettled(
        models.map(async model => {
          const url = String(model.modelConfig.responses_url)
          let decision = decisions.get(url)
          if (!decision) {
            decision = resolve(url)
            decisions.set(url, decision)
          }
          const proxyUrl = await decision
          return proxyUrl
            ? { ...model, modelConfig: { ...model.modelConfig, proxy: { url: proxyUrl } } }
            : model
        })
      )
      return results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []))
    } catch {
      // A proxy settings error must leave the rest of the device model catalog usable.
      return []
    }
  }

  openWorkbenchRuntime(launch: WorkbenchRuntimeLaunch): Promise<WorkbenchRuntimeSnapshot> {
    if (!this.started) {
      return Promise.reject(new Error('Core desktop runtime is not ready'))
    }
    const existing = this.workbench.get(launch.tabId)
    if (existing) return Promise.resolve(existing)
    return this.workbench.open(this.enrichWorkbenchLaunch(launch))
  }

  private enrichWorkbenchLaunch(launch: WorkbenchRuntimeLaunch): WorkbenchRuntimeLaunch {
    if (launch.hostPipe) return launch
    if (launch.environment?.WEWORK_DSH_BROWSER_AUTH !== '1') return launch
    const host = this.options.createWorkbenchHostPipe?.(launch.tabId)
    if (!host) return launch
    return {
      ...launch,
      hostPipe: host.hostPipe,
      hostPrincipal: host.principal,
    }
  }

  listCoreDshPlugins(): Promise<CoreDshPlugin[]> {
    return this.requiredCoreDshPlugins().list()
  }

  pluginSettingsPage(target: string | undefined, offset: number, count: number) {
    return this.requiredCoreDshPlugins().settingsPage(target, offset, count)
  }

  async isolateFailedStartupPlugin(name: string): Promise<boolean> {
    if (this.startupPluginOverrides.has(name)) return false
    const entries = await this.requiredCoreDshPlugins().startupPluginEntries(name)
    if (!entries.length) return false
    this.startupPluginOverrides.set(name, entries)
    return true
  }

  private clearStartupPluginIsolation(name: string): void {
    this.startupPluginOverrides.delete(name)
    this.failedCorePlugins.delete(name)
  }

  installCoreDshPlugin(spec: string, expected?: CoreDshPackageIdentity): Promise<CoreDshPlugin[]> {
    return this.requiredCoreDshPlugins().install(spec, expected)
  }

  updateCoreDshPlugin(name: string): Promise<CoreDshPlugin[]> {
    return this.requiredCoreDshPlugins().update(name)
  }

  setCoreDshPluginEnabled(
    name: string,
    enabled: boolean,
    verify?: () => Promise<void>
  ): Promise<CoreDshPlugin[]> {
    return this.requiredCoreDshPlugins().setEnabled(name, enabled, verify)
  }

  uninstallCoreDshPlugin(name: string): Promise<CoreDshPlugin[]> {
    return this.requiredCoreDshPlugins().uninstall(name)
  }

  workbenchRuntime(tabId: string): WorkbenchRuntimeSnapshot | null {
    return this.workbench.get(tabId)
  }

  closeWorkbenchRuntime(tabId: string): Promise<void> {
    return this.workbench.close(tabId)
  }

  restartCoreDsh(): Promise<void> {
    if (!this.started) throw new Error('Core desktop runtime is not ready')
    const generation = this.lifecycleGeneration
    const current = this.restartOperation
    if (current?.generation === generation) return current.promise
    const promise = this.performRestartCoreDsh().finally(() => {
      // Clear only this operation's registration: a stale generation's
      // settled flight must never drop a newer generation's authority.
      if (this.restartOperation?.promise === promise) this.restartOperation = null
    })
    this.restartOperation = { generation, promise }
    return promise
  }

  private async performRestartCoreDsh(): Promise<void> {
    const generation = this.lifecycleGeneration
    const previous = this.coreDsh
    this.coreDsh = null
    this.coreDshPlugins = null
    await previous?.stop()
    if (this.lifecycleGeneration !== generation) return
    if (this.deferredAttachOperation) {
      await this.deferredAttachOperation
      if (this.lifecycleGeneration !== generation) return
    }
    try {
      if (this.executorUnavailable) await this.startExecutor(generation)
      if (this.lifecycleGeneration !== generation) return
      await this.startCoreDsh()
    } catch (error) {
      if (this.lifecycleGeneration === generation) this.coreDsh = null
      throw error
    }
  }

  stop(): Promise<void> {
    if (this.stopOperation) return this.stopOperation
    const operation = this.performStop().finally(() => {
      if (this.stopOperation === operation) this.stopOperation = null
    })
    void operation.catch(() => undefined)
    this.stopOperation = operation
    return operation
  }

  private async performStop(): Promise<void> {
    this.lifecycleGeneration += 1
    this.localModelSync = Promise.resolve()
    this.started = false
    this.startupMigrationSettledGeneration = null
    this.deferredMigrationRecoveryAttached = false
    this.deferredMigrationCompleted = false
    this.executorDeferred = false
    this.deferredExecutorEndpoint = null
    this.deferredAttachOperation = null
    this.startupMigrationAbort?.abort()
    const migrationDone = this.startupMigrationDone?.promise
    const coreDsh = this.coreDsh
    this.coreDsh = null
    this.coreDshPlugins = null
    this.executorUnavailable = this.executor !== null
    const [, , , executorResult] = await Promise.allSettled([
      migrationDone,
      this.workbench.stop(),
      coreDsh?.stop(),
      this.stopExecutor(this.executor),
    ])
    if (executorResult.status === 'rejected') throw executorResult.reason
    if (!this.executor) this.executorUnavailable = false
  }

  private async stopExecutor(executor: ManagedExecutorHandle | null): Promise<void> {
    if (!executor) return
    await executor.stop()
    if (this.executor === executor) this.executor = null
  }

  private async startExecutor(generation: number): Promise<ManagedExecutorHandle | null> {
    try {
      const executor = await this.prepareExecutor(generation)
      if (this.lifecycleGeneration !== generation) return null
      if (!executor && this.options.requireExecutor)
        throw new Error('The selected release requires a managed Executor')
      await this.startPreparedExecutor(executor, generation)
      return executor
    } catch (error) {
      if (this.lifecycleGeneration !== generation) return null
      if (error instanceof StartupMigrationPendingError) {
        this.executorUnavailable = true
        this.executorDeferred = true
        return null
      }
      if (this.options.requireExecutor) throw error
      this.executorUnavailable = true
      this.executorDeferred = false
      console.error('[executor] Local execution is unavailable', error)
      return null
    }
  }

  private attachDeferredExecutor(generation: number): Promise<void> {
    if (
      this.lifecycleGeneration !== generation ||
      !this.started ||
      !this.executorDeferred ||
      this.executor ||
      this.restartOperation?.generation === generation
    ) {
      return Promise.resolve()
    }
    if (this.deferredAttachOperation) return this.deferredAttachOperation
    const operation = (async () => {
      try {
        const executor = await this.startExecutor(generation)
        if (this.lifecycleGeneration !== generation || !executor || this.executorUnavailable) {
          return
        }
        this.executorDeferred = false
        this.deferredExecutorEndpoint = null
        this.options.onDeferredExecutorReady?.()
      } catch (error) {
        console.warn('[runtime-work-storage] Deferred local Executor attach failed', error)
      }
    })().finally(() => {
      if (this.deferredAttachOperation === operation) this.deferredAttachOperation = null
    })
    this.deferredAttachOperation = operation
    return operation
  }

  private async prepareExecutor(generation: number): Promise<ManagedExecutorHandle | null> {
    if (this.executor) {
      await this.stopExecutor(this.executor)
      if (this.lifecycleGeneration !== generation) return null
    }
    const executorPath = this.options.environment.WEWORK_EXECUTOR_PATH?.trim()
    if (!executorPath) return null
    if (this.startupMigrationDone && this.startupMigrationDone.generation !== generation) {
      await this.startupMigrationDone.promise.catch(() => {})
      if (this.lifecycleGeneration !== generation) return null
    }
    const compatibilityPromise = assertExecutorWorkbenchCompatibility(this.options.environment)
    let trackedMigration =
      this.startupMigrationDone?.generation === generation
        ? this.startupMigrationDone.promise
        : null
    if (!trackedMigration && this.startupMigrationSettledGeneration !== generation) {
      const migrationAbort = new AbortController()
      this.startupMigrationAbort = migrationAbort
      this.deferredMigrationRecoveryAttached = false
      this.deferredMigrationCompleted = false
      const migrationTask = ensureStartupRuntimeWorkStorageMigrated({
        executorPath,
        environment: this.options.environment,
        signal: migrationAbort.signal,
        beforeMigrate: async () => {
          await compatibilityPromise
        },
        migrate: this.options.migrateRuntimeWorkStorage,
        acquireLock: this.options.acquireRuntimeWorkMigrationLock,
        assertHomeIdle: this.options.assertRuntimeWorkHomeIdle,
        onMigrationAttempt: phase => this.startupStep('executor-storage-migration', phase),
      }).then(status => {
        if (
          this.lifecycleGeneration === generation &&
          !migrationAbort.signal.aborted &&
          status !== 'lock_unavailable'
        ) {
          this.startupMigrationSettledGeneration = generation
        }
        return status
      })
      const entry = {
        generation,
        promise: migrationTask.finally(() => {
          if (this.startupMigrationAbort === migrationAbort) this.startupMigrationAbort = null
          if (this.startupMigrationDone === entry) this.startupMigrationDone = null
        }),
      }
      // Compatibility rejections are surfaced through compatibilityPromise below.
      void entry.promise.catch(() => {})
      this.startupMigrationDone = entry
      trackedMigration = entry.promise
    }
    // Always enforce executor schema compatibility without applying the migration wait cutoff.
    const [deviceId, deviceName, environment] = await Promise.all([
      this.resolveDesktopDeviceId(),
      resolveDesktopDeviceName({
        environment: this.options.environment,
      }),
      managedMcpExecutorEnvironment(this.options.environment, this.options.managedMcpNode),
      compatibilityPromise,
    ])
    if (this.lifecycleGeneration !== generation) return null
    if (trackedMigration) {
      const migrationOutcome = await waitWithinBudget(
        trackedMigration,
        this.options.startupMigrationWaitMs ?? DEFAULT_STARTUP_MIGRATION_WAIT_MS
      )
      if (this.lifecycleGeneration !== generation) return null
      if (!migrationOutcome.settled) {
        this.deferredExecutorEndpoint ??= createExecutorEndpointConfig()
        if (!this.deferredMigrationRecoveryAttached) {
          this.deferredMigrationRecoveryAttached = true
          void trackedMigration.then(
            status => {
              this.deferredMigrationRecoveryAttached = false
              if (this.lifecycleGeneration !== generation) return
              if (status === 'lock_unavailable') {
                console.warn(
                  '[runtime-work-storage] Deferred startup migration could not acquire Home lock; keeping local execution unavailable'
                )
                return
              }
              if (this.started && this.executorDeferred) {
                void this.attachDeferredExecutor(generation)
              } else {
                this.deferredMigrationCompleted = true
              }
            },
            error => {
              this.deferredMigrationRecoveryAttached = false
              console.warn(
                '[runtime-work-storage] Deferred startup migration settled with error',
                error
              )
            }
          )
        }
        console.warn(
          '[runtime-work-storage] Startup migration exceeded wait budget; opening workbench with local execution deferred'
        )
        throw new StartupMigrationPendingError()
      }
      if (migrationOutcome.value === 'lock_unavailable') {
        console.warn(
          '[runtime-work-storage] Home migration lock unavailable; refusing to start competing local Executor'
        )
        throw new StartupMigrationLockUnavailableError()
      }
    }
    let executor: ManagedExecutorHandle | null = null
    const executorOptions: ManagedExecutorRuntimeOptions = {
      command: executorPath,
      args: jsonArrayEnvironment(this.options.environment, 'WEWORK_EXECUTOR_ARGS_JSON'),
      environment,
      dataDirectory: this.options.dataDirectory,
      logDirectory: this.options.logDirectory,
      deviceId,
      deviceName,
      ...(this.deferredExecutorEndpoint
        ? {
            endpoint: this.deferredExecutorEndpoint.endpoint,
            token: this.deferredExecutorEndpoint.token,
          }
        : {}),
      workbenchSettings: this.options.workbenchSettings,
      onEvent: this.options.onExecutorEvent,
      onRestarted: () => {
        if (
          this.lifecycleGeneration !== generation ||
          !executor ||
          this.executor !== executor ||
          this.executorUnavailable
        ) {
          return
        }
        void this.syncLocalModels().catch(error => {
          console.warn('[runtime] local model synchronization after executor restart failed', error)
        })
        this.options.onExecutorRestarted?.()
      },
    }
    executor =
      this.options.createExecutor?.(executorOptions) ?? new ManagedExecutorRuntime(executorOptions)
    this.executor = executor
    return executor
  }

  private async startPreparedExecutor(
    executor: ManagedExecutorHandle | null,
    generation: number
  ): Promise<void> {
    if (!executor) return
    this.startupStep('executor-start', 'started')
    try {
      await executor.start()
      if (this.lifecycleGeneration !== generation) return
      this.executorUnavailable = false
      this.executorDeferred = false
      this.deferredExecutorEndpoint = null
      void this.syncLocalModels().catch(error => {
        console.warn('[runtime] initial local model synchronization failed', error)
      })
      this.startupStep('executor-start', 'completed')
    } catch (error) {
      if (this.lifecycleGeneration === generation) {
        await this.stopExecutor(executor).catch(stopError => {
          console.warn(
            '[DesktopRuntime] Failed to stop the Executor after startup error',
            stopError
          )
        })
      }
      this.startupStep('executor-start', 'failed')
      throw error
    }
  }

  private async startCoreDsh(): Promise<void> {
    const generation = this.lifecycleGeneration
    const launch = await this.prepareCoreDshLaunch()
    if (this.lifecycleGeneration !== generation || !launch) return
    const prepared = this.createPreparedCoreDsh(launch, this.executor)
    await this.startPreparedCoreDsh(prepared, generation)
  }

  private async prepareCoreDshLaunch(): Promise<PreparedCoreDshLaunch | null> {
    this.failedCorePlugins.clear()
    for (const name of this.startupPluginOverrides.keys()) this.failedCorePlugins.add(name)
    this.startupStep('core-dsh-prepare', 'started')
    const generation = this.lifecycleGeneration
    const externalDshUrl = this.options.environment.WEWORK_CORE_DSH_URL?.trim()
    const dshCommand = this.options.environment.WEWORK_CORE_DSH_COMMAND?.trim()
    const managedRoot = this.options.environment.WEWORK_HARNESS_RUNTIME_ROOT?.trim()
    let command = dshCommand
    let args = jsonArrayEnvironment(this.options.environment, 'WEWORK_CORE_DSH_ARGS_JSON')
    let cwd: string | undefined
    let dshHome: string | undefined
    let runtimeEnvironment = this.options.environment
    let plugins: CoreDshPluginManager | null = null
    let managedRuntime: PreparedCoreDshRuntime | null = null
    if (!externalDshUrl && !dshCommand) {
      if (!managedRoot) {
        throw new Error(
          'WEWORK_HARNESS_RUNTIME_ROOT is required when DSH is not externally managed'
        )
      }
      managedRuntime = await prepareCoreDshRuntime({
        runtimeRoot: managedRoot,
        dataDirectory: this.options.dataDirectory,
        environment: this.options.environment,
      })
      if (this.lifecycleGeneration !== generation) return null
      cwd = managedRuntime.cwd
      dshHome = managedRuntime.dshHome
      runtimeEnvironment = managedRuntime.environment
      plugins = new CoreDshPluginManager({
        dshHome: managedRuntime.dshHome,
        runtimeRoot: managedRuntime.cwd,
        dshEntry: managedRuntime.entry,
        nodeCommand: managedRuntime.command,
        environment: managedRuntime.environment,
        confirmInstall: this.options.confirmPluginInstall,
        failedPlugins: this.failedCorePlugins,
        managedPackages: managedRuntime.managedPackages,
        onPluginMutated: name => this.clearStartupPluginIsolation(name),
      })
      if (this.options.readWorkbenchMode) {
        recordReleaseDiagnostic('core-preparation', { phase: 'mode-read-start' }, true)
        const mode = await this.options.readWorkbenchMode()
        recordReleaseDiagnostic('core-preparation', { phase: 'mode-apply-start' }, true)
        await applyWorkbenchModeToCorePlugins(mode, plugins)
        recordReleaseDiagnostic('core-preparation', { phase: 'mode-apply-finish' }, true)
        if (this.lifecycleGeneration !== generation) return null
      }
      const developmentRoot = this.options.environment.WEWORK_PLUGIN_DEVELOPMENT_ROOT?.trim()
      if (developmentRoot) {
        const developmentPlugin = await plugins.ensureDevelopmentPlugin(developmentRoot)
        if (this.lifecycleGeneration !== generation) return null
        this.developmentPlugin = developmentPlugin
      }
    }
    if (this.lifecycleGeneration !== generation) return null
    const dshUrl = externalDshUrl || 'http://127.0.0.1:0'
    const deviceId = await this.resolveDesktopDeviceId()
    if (this.lifecycleGeneration !== generation) return null
    if (managedRuntime) {
      const overridePath = join(managedRuntime.dshHome, 'wework-startup-plugin-overrides.json')
      let patch: string | undefined
      if (this.startupPluginOverrides.size) {
        patch = overridePath
        await atomicReleaseWrite(
          patch,
          JSON.stringify([...this.startupPluginOverrides.values()].flat())
        )
      } else {
        await rm(overridePath, { force: true }).catch(() => {})
      }
      const launch = createCoreDshLaunch(managedRuntime, 0, patch)
      command = launch.command
      args = launch.args
    }
    const runtimeOptions: DshRuntimeOptions = {
      name: 'dsh-core',
      url: dshUrl,
      probeUrls: [
        `${dshUrl}/wework/electron-host/v1`,
        `${dshUrl}/wework/executor/v1`,
        `${dshUrl}/wework/terminal/v1`,
        `${dshUrl}${CORE_APP_PATH}`,
      ],
      ...(command ? { command } : {}),
      args,
      ...(cwd ? { cwd } : {}),
      logDirectory: this.options.logDirectory,
      logFileName: 'dsh-core-runtime.log',
      startTimeoutMs: CORE_DSH_START_TIMEOUT_MS,
      onStderrLine: line => {
        // Harness skips bundles whose package or patch cannot be loaded.
        const skipped = /^dsh: skipping profile bundle "([@a-zA-Z0-9._/-]+)":/.exec(line)
        // Its optional activation audit also reports each inactive package.
        const inactive = /^[\w.-]+ \(([@a-zA-Z0-9._/-]+)\):/.exec(line)
        const name = skipped?.[1] ?? inactive?.[1]
        if (name) this.failedCorePlugins.add(name)
      },
      env: {
        ...runtimeEnvironment,
        ...this.options.hostPipe.environment(),
        ...(dshHome ? { DSH_HOME: dshHome } : {}),
        WEGENT_APP_IPC_DEVICE_ID: deviceId,
      },
      hostPipe: this.options.hostPipe,
    }
    if (this.lifecycleGeneration !== generation) return null
    this.startupStep('core-dsh-prepare', 'completed')
    return { plugins, runtimeOptions }
  }

  private resolveDesktopDeviceId(): Promise<string> {
    this.desktopDeviceId ??= resolveDesktopDeviceId({
      applicationId: this.options.applicationId,
      environment: this.options.environment,
      dataDirectory: this.options.dataDirectory,
    })
    return this.desktopDeviceId
  }

  private createPreparedCoreDsh(
    launch: PreparedCoreDshLaunch,
    executor: ManagedExecutorHandle | null
  ): PreparedCoreDsh {
    const deferredEndpoint =
      this.executorDeferred && this.deferredExecutorEndpoint ? this.deferredExecutorEndpoint : null
    const env: NodeJS.ProcessEnv = {
      ...launch.runtimeOptions.env,
      ...executor?.environment(),
      ...(deferredEndpoint
        ? {
            WEWORK_EXECUTOR_ENDPOINT: deferredEndpoint.endpoint,
            WEWORK_EXECUTOR_TOKEN: deferredEndpoint.token,
            WEWORK_MANAGED_EXECUTOR_DEFERRED: '1',
          }
        : {}),
      WEWORK_MANAGED_EXECUTOR_UNAVAILABLE:
        this.executorUnavailable && !deferredEndpoint ? '1' : undefined,
    }
    if (this.executorUnavailable && !deferredEndpoint) {
      delete env.WEWORK_EXECUTOR_ENDPOINT
      delete env.WEWORK_EXECUTOR_TOKEN
      delete env.WEWORK_MANAGED_EXECUTOR_DEFERRED
    } else if (!deferredEndpoint) {
      delete env.WEWORK_MANAGED_EXECUTOR_DEFERRED
    }
    return {
      plugins: launch.plugins,
      runtime: this.createCoreDsh({
        ...launch.runtimeOptions,
        probeUrls:
          this.executorUnavailable || deferredEndpoint
            ? launch.runtimeOptions.probeUrls?.filter(url => !url.endsWith('/wework/executor/v1'))
            : launch.runtimeOptions.probeUrls,
        env,
      }),
    }
  }

  private async startPreparedCoreDsh(prepared: PreparedCoreDsh, generation: number): Promise<void> {
    const { plugins, runtime } = prepared
    this.coreDsh = runtime
    if (plugins) this.coreDshPlugins = plugins
    this.startupStep('core-dsh-process-start', 'started')
    try {
      await runtime.start()
      if (this.lifecycleGeneration !== generation) {
        await runtime.stop().catch(() => {})
        if (this.coreDsh === runtime) this.coreDsh = null
        if (this.coreDshPlugins === plugins) this.coreDshPlugins = null
        return
      }
      this.startupStep('core-dsh-process-start', 'completed')
    } catch (error) {
      if (this.coreDsh === runtime) this.coreDsh = null
      if (this.coreDshPlugins === plugins) this.coreDshPlugins = null
      await runtime.stop().catch(() => {})
      this.startupStep('core-dsh-process-start', 'failed')
      throw error
    }
  }

  private startupStep(
    step: string,
    status: 'started' | 'completed' | 'failed',
    details: Record<string, unknown> = {}
  ): void {
    this.options.onStartupStep?.(step, status, details)
  }

  private createCoreDsh(options: DshRuntimeOptions): CoreDshHandle {
    return this.options.createCoreDsh
      ? this.options.createCoreDsh(options)
      : new DshRuntime(options)
  }

  private requiredCoreDshPlugins(): CoreDshPluginManager {
    if (!this.coreDshPlugins) {
      throw new Error('Core DSH plugin management requires the managed desktop runtime')
    }
    return this.coreDshPlugins
  }
}

function jsonArrayEnvironment(environment: NodeJS.ProcessEnv, name: string): string[] {
  const raw = environment[name]?.trim()
  if (!raw) return []
  const value = JSON.parse(raw) as unknown
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`${name} must be a JSON string array`)
  }
  return value
}

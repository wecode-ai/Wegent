import type { LocalJsonReadError } from '../runtime/local-json.js'
import {
  OPERATION_TIMEOUT_CODE,
  isOperationTimeoutError,
  runWithTimeout,
  waitForSignal,
} from '../runtime/timeout.js'

export type StartupRecoveryMode = 'retry' | 'workbench' | 'renderer-state' | 'app-state'

export const STARTUP_RECOVERY_OPERATION_TIMEOUT_MS = 60_000

export type StartupRecoveryActionResult =
  | { ok: true }
  | {
      ok: false
      code: typeof OPERATION_TIMEOUT_CODE | 'STARTUP_RECOVERY_FAILED'
      message: string
    }

export async function runStartupRecoveryAction(
  operation: () => Promise<void>
): Promise<StartupRecoveryActionResult> {
  try {
    await operation()
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      code: isOperationTimeoutError(error) ? OPERATION_TIMEOUT_CODE : 'STARTUP_RECOVERY_FAILED',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

export interface StartupRecoveryOptions {
  timeoutMs?: number
}

export interface StartupRecoveryDependencies {
  rendererStorage: {
    clear: () => Promise<void>
    canRepairStartup: (error: unknown) => boolean
    repairStartupState: () => Promise<string | null>
  }
  preferences: {
    clear: () => Promise<void>
  }
  cloudCredentials: {
    clear: () => Promise<void>
  }
  clearCache: () => Promise<void>
  clearAppStorage: () => Promise<void>
  clearUserStorage: () => Promise<void>
  prepareCleanup: (signal?: AbortSignal) => Promise<void>
  clearRuntimeFiles: () => Promise<void>
  clearUserFiles: () => Promise<void>
  clearOpenAiCatalog: () => Promise<void>
  disablePlugin: (name: string) => Promise<void>
  log: (
    step: string,
    status: 'started' | 'completed' | 'failed',
    details?: Record<string, unknown>
  ) => void
  relaunch: (signal?: AbortSignal) => void | Promise<void>
  shutdown: () => void
  isShuttingDown?: () => boolean
}

export function assertStartupRecoverySender(senderId: number, splashWebContentsId: number | null) {
  if (splashWebContentsId === null || senderId !== splashWebContentsId) {
    throw new Error('Startup recovery is only available from the startup splash')
  }
}

export class StartupRecoveryService {
  private operation: Promise<void> | null = null
  private pendingMutation: Promise<void> | null = null
  private readonly timeoutMs: number

  constructor(
    private readonly dependencies: StartupRecoveryDependencies,
    options: StartupRecoveryOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? STARTUP_RECOVERY_OPERATION_TIMEOUT_MS
  }

  repairStartup(failure: LocalJsonReadError | null): Promise<void> {
    if (!failure) return this.run('workbench')
    if (this.dependencies.rendererStorage.canRepairStartup(failure))
      return this.run('renderer-state')
    return Promise.reject(new Error('This file requires manual recovery'))
  }

  run(mode: StartupRecoveryMode): Promise<void> {
    if (this.operation) return this.operation
    this.operation = runWithTimeout(
      signal => this.runOnce(mode, signal),
      this.timeoutMs,
      'Startup recovery timed out'
    ).catch(error => {
      this.operation = null
      throw error
    })
    return this.operation
  }

  disablePlugin(name: string): Promise<void> {
    if (this.operation) return this.operation
    this.operation = runWithTimeout(
      signal => this.disablePluginOnce(name, signal),
      this.timeoutMs,
      'Startup recovery plugin disable timed out'
    ).catch(error => {
      this.operation = null
      throw error
    })
    return this.operation
  }

  private async runOnce(mode: StartupRecoveryMode, signal: AbortSignal): Promise<void> {
    this.dependencies.log(`startup-recovery-${mode}-cleanup`, 'started')
    try {
      signal.throwIfAborted()
      await this.awaitPendingMutation(signal)
      if (mode !== 'retry') {
        await waitForSignal(
          this.trackMutation(() => this.dependencies.prepareCleanup(signal)),
          signal
        )
        signal.throwIfAborted()
      }
      if (mode === 'renderer-state') {
        await this.cleanupStep(
          'renderer-storage-backup',
          async () => {
            const backup = await this.dependencies.rendererStorage.repairStartupState()
            if (backup)
              this.dependencies.log('startup-recovery-renderer-storage-backed-up', 'completed', {
                path: backup,
              })
          },
          signal
        )
      }
      if (mode === 'workbench' || mode === 'app-state') {
        await this.cleanupStep('runtime-files', this.dependencies.clearRuntimeFiles, signal)
        await this.cleanupStep('cache', this.dependencies.clearCache, signal)
        await this.cleanupStep('app-cache-storage', this.dependencies.clearAppStorage, signal)
      }
      if (mode === 'app-state') {
        await this.cleanupStep('user-browser-storage', this.dependencies.clearUserStorage, signal)
        await this.cleanupStep('user-files', this.dependencies.clearUserFiles, signal)
        // A rebuildable catalog must not stop user data cleanup or relaunch.
        await this.cleanupStep(
          'openai-catalog',
          this.dependencies.clearOpenAiCatalog,
          signal
        ).catch(() => {})
        signal.throwIfAborted()
        await this.cleanupStep(
          'renderer-storage',
          () => this.dependencies.rendererStorage.clear(),
          signal
        )
        await this.cleanupStep('preferences', () => this.dependencies.preferences.clear(), signal)
        await this.cleanupStep(
          'cloud-credentials',
          () => this.dependencies.cloudCredentials.clear(),
          signal
        )
      }
      this.dependencies.log(`startup-recovery-${mode}-cleanup`, 'completed')
    } catch (error) {
      this.dependencies.log(`startup-recovery-${mode}-cleanup`, 'failed', {
        errorType: error instanceof Error ? error.name : typeof error,
      })
      throw error
    }
    signal.throwIfAborted()
    await waitForSignal(
      this.trackMutation(() => this.dependencies.relaunch(signal)),
      signal
    )
    signal.throwIfAborted()
    this.dependencies.log('startup-recovery-relaunch', 'completed')
    this.dependencies.shutdown()
  }

  private async cleanupStep(
    name: string,
    cleanup: () => Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    const step = `startup-recovery-clear-${name}`
    signal.throwIfAborted()
    this.dependencies.log(step, 'started')
    try {
      await waitForSignal(this.trackMutation(cleanup), signal)
      this.dependencies.log(step, 'completed')
    } catch (error) {
      this.dependencies.log(step, 'failed', {
        errorType: error instanceof Error ? error.name : typeof error,
      })
      throw error
    }
  }

  private async disablePluginOnce(name: string, signal: AbortSignal): Promise<void> {
    this.dependencies.log('startup-recovery-disable-plugin', 'started', { plugin: name })
    try {
      signal.throwIfAborted()
      await this.awaitPendingMutation(signal)
      if (this.dependencies.isShuttingDown?.()) throw new Error('The application is shutting down')
      await waitForSignal(
        this.trackMutation(() => this.dependencies.disablePlugin(name)),
        signal
      )
      this.dependencies.log('startup-recovery-disable-plugin', 'completed', { plugin: name })
    } catch (error) {
      this.dependencies.log('startup-recovery-disable-plugin', 'failed', {
        errorType: error instanceof Error ? error.name : typeof error,
        plugin: name,
      })
      throw error
    }
    signal.throwIfAborted()
    await waitForSignal(
      this.trackMutation(() => this.dependencies.relaunch(signal)),
      signal
    )
    signal.throwIfAborted()
    this.dependencies.log('startup-recovery-relaunch', 'completed')
    this.dependencies.shutdown()
  }

  private async awaitPendingMutation(signal: AbortSignal): Promise<void> {
    const pending = this.pendingMutation
    if (!pending) return
    await waitForSignal(pending, signal)
    signal.throwIfAborted()
  }

  private trackMutation<T>(operation: () => T | Promise<T>): Promise<T> {
    const task = Promise.resolve().then(operation)
    const settled = task.then(
      () => undefined,
      () => undefined
    )
    this.pendingMutation = settled
    void settled.then(() => {
      if (this.pendingMutation === settled) this.pendingMutation = null
    })
    return task
  }
}

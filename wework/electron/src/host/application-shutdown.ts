import { runWithTimeout } from '../runtime/timeout.js'

export const APPLICATION_SHUTDOWN_STEP_TIMEOUT_MS = 10_000

export interface ApplicationShutdownOptions {
  stepTimeoutMs?: number
}

export interface ApplicationShutdownDependencies {
  cancelStartupPresentation: () => void
  stopServices: () => Promise<void>
  closeStartupSplash: () => Promise<void>
  closeLocalStores: () => Promise<void>
  awaitReleaseConfirmation: () => Promise<void> | undefined
  onError: (error: unknown) => void
  onStateChange?: (state: { isShuttingDown: boolean; isExiting: boolean }) => void
}

/**
 * Coordinates service teardown separately from final application exit so that
 * startup recovery failures can retry teardown or still allow the user to close
 * the recovery splash and quit cleanly.
 */
export class ApplicationShutdownCoordinator {
  private servicesStopped = false
  private stoppingServices = false
  private exiting = false
  private servicesPromise: Promise<void> | null = null
  private serviceStop: Promise<void> | null = null
  private splashClosePromise: Promise<void> | null = null
  private exitPromise: Promise<void> | null = null
  private readonly stepTimeoutMs: number

  constructor(
    private readonly dependencies: ApplicationShutdownDependencies,
    options: ApplicationShutdownOptions = {}
  ) {
    this.stepTimeoutMs = options.stepTimeoutMs ?? APPLICATION_SHUTDOWN_STEP_TIMEOUT_MS
  }

  get isShuttingDown(): boolean {
    return this.exiting || this.stoppingServices || this.servicesStopped
  }

  get isExiting(): boolean {
    return this.exiting
  }

  async prepare(keepStartupSplash = false): Promise<void> {
    try {
      await this.stopServicesOnce()
    } finally {
      if (!keepStartupSplash) {
        await this.closeStartupSplashOnce()
      }
    }
  }

  requestExit(exit: () => void): Promise<void> {
    if (this.exitPromise) return this.exitPromise
    this.exiting = true
    this.notifyState()
    this.exitPromise = (async () => {
      try {
        await this.prepare(false)
      } catch (error) {
        this.dependencies.onError(error)
      }
      try {
        await this.runBoundedStep('Local stores did not close', () =>
          this.dependencies.closeLocalStores()
        )
      } catch (error) {
        this.dependencies.onError(error)
      }
      try {
        await this.runBoundedStep('Release confirmation did not complete', () =>
          Promise.resolve(this.dependencies.awaitReleaseConfirmation())
        )
      } catch (error) {
        this.dependencies.onError(error)
      }
      exit()
    })()
    return this.exitPromise
  }

  private stopServicesOnce(): Promise<void> {
    if (this.servicesPromise) return this.servicesPromise
    this.stoppingServices = true
    this.notifyState()
    this.dependencies.cancelStartupPresentation()
    const attempt = this.runBoundedStep('Desktop services did not stop', () =>
      this.startServiceStop()
    )
      .then(() => {
        this.servicesStopped = true
        this.stoppingServices = false
        this.notifyState()
      })
      .catch(error => {
        this.stoppingServices = false
        if (this.servicesPromise === attempt) this.servicesPromise = null
        this.notifyState()
        throw error
      })
    this.servicesPromise = attempt
    return attempt
  }

  private startServiceStop(): Promise<void> {
    if (this.serviceStop) return this.serviceStop
    const stop = Promise.resolve().then(() => this.dependencies.stopServices())
    this.serviceStop = stop
    void stop.then(
      () => undefined,
      () => {
        if (this.serviceStop === stop) this.serviceStop = null
      }
    )
    return stop
  }

  private notifyState(): void {
    this.dependencies.onStateChange?.({
      isShuttingDown: this.isShuttingDown,
      isExiting: this.isExiting,
    })
  }

  private closeStartupSplashOnce(): Promise<void> {
    if (this.splashClosePromise) return this.splashClosePromise
    const attempt = this.runBoundedStep('Startup splash did not close', () =>
      this.dependencies.closeStartupSplash()
    ).catch(error => {
      if (this.splashClosePromise === attempt) this.splashClosePromise = null
      throw error
    })
    this.splashClosePromise = attempt
    return attempt
  }

  private runBoundedStep(description: string, operation: () => Promise<void>): Promise<void> {
    return runWithTimeout(
      () => operation(),
      this.stepTimeoutMs,
      `${description} within ${this.stepTimeoutMs}ms`
    )
  }
}

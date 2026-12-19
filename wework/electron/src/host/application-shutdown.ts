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
  private splashClosePromise: Promise<void> | null = null
  private exitPromise: Promise<void> | null = null

  constructor(private readonly dependencies: ApplicationShutdownDependencies) {}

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
        await this.dependencies.closeLocalStores()
      } catch (error) {
        this.dependencies.onError(error)
      }
      try {
        await this.dependencies.awaitReleaseConfirmation()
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
    const attempt = this.dependencies
      .stopServices()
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

  private notifyState(): void {
    this.dependencies.onStateChange?.({
      isShuttingDown: this.isShuttingDown,
      isExiting: this.isExiting,
    })
  }

  private closeStartupSplashOnce(): Promise<void> {
    if (this.splashClosePromise) return this.splashClosePromise
    const attempt = this.dependencies.closeStartupSplash().catch(error => {
      if (this.splashClosePromise === attempt) this.splashClosePromise = null
      throw error
    })
    this.splashClosePromise = attempt
    return attempt
  }
}

import { powerSaveBlocker } from 'electron'

export class SystemSleepController {
  private readonly activeSources = new Set<string>()
  private blockerId: number | null = null
  private enabled = true
  private away = false
  private transition: Promise<boolean> | null = null
  private stopped = false

  get awayMode(): boolean {
    return this.away
  }

  get blocked(): boolean {
    return this.blockerId !== null && powerSaveBlocker.isStarted(this.blockerId)
  }

  // All workbench windows share the same session. Publish only an acknowledged change.
  setAwayMode(enabled: boolean, apply: (enabled: boolean) => Promise<void>): Promise<boolean> {
    if (this.stopped) return Promise.reject(new Error('Workbench is shutting down'))
    if (this.transition) {
      if (enabled !== this.away) return this.transition
      return this.transition.then(() => this.setAwayMode(enabled, apply))
    }
    if (enabled === this.away) return Promise.resolve(enabled)
    const transition = Promise.resolve()
      .then(async () => {
        this.reconcile()
        if (!this.blocked) throw new Error('Could not prevent system sleep')
        await apply(enabled)
        if (this.stopped) throw new Error('Workbench is shutting down')
        this.away = enabled
        return enabled
      })
      .finally(() => {
        this.transition = null
        this.reconcile()
      })
    this.transition = transition
    return transition
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    this.reconcile()
  }

  setTaskActive(source: string, active: boolean): void {
    if (active) this.activeSources.add(source)
    else this.activeSources.delete(source)
    console.log(
      `System sleep task activity: source=${source} active=${active} count=${this.activeSources.size}`
    )
    this.reconcile()
  }

  stop(): void {
    this.stopped = true
    this.activeSources.clear()
    this.away = false
    this.reconcile()
  }

  handleExecutorEvent(event: string, payload: Record<string, unknown>): void {
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : null
    if (!taskId) return
    const source = `executor:${taskId}`
    if (event === 'response.created') {
      this.setTaskActive(source, true)
      return
    }
    if (
      event === 'response.completed' ||
      event === 'response.failed' ||
      event === 'response.incomplete'
    ) {
      this.setTaskActive(source, false)
    }
  }

  private reconcile(): void {
    if (
      !this.stopped &&
      (this.away || this.transition || (this.enabled && this.activeSources.size > 0))
    ) {
      if (!this.blocked) {
        this.blockerId = powerSaveBlocker.start('prevent-app-suspension')
        console.log('Inhibited idle system sleep')
      }
      return
    }
    if (this.blockerId !== null && this.blocked) {
      powerSaveBlocker.stop(this.blockerId)
      console.log('Released idle system sleep inhibition')
    }
    this.blockerId = null
  }
}

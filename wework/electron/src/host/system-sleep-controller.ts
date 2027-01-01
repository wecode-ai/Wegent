import { powerSaveBlocker } from 'electron'

export class SystemSleepController {
  private readonly activeSources = new Set<string>()
  private blockerId: number | null = null
  private enabled = true
  private preventSleep = false
  private stopped = false

  get blocked(): boolean {
    return this.blockerId !== null && powerSaveBlocker.isStarted(this.blockerId)
  }

  setPreventSleep(enabled: boolean): void {
    this.reconcile(enabled)
    if (enabled && !this.blocked) throw new Error('Could not prevent system sleep')
    this.preventSleep = enabled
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
    this.preventSleep = false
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

  private reconcile(preventSleep = this.preventSleep): void {
    if (!this.stopped && (preventSleep || (this.enabled && this.activeSources.size > 0))) {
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

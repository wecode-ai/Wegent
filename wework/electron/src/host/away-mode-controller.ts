import { inactiveAwayMode, type AwayMode, type AwayOption } from '../shared/away-mode.js'

type ApplyOption = (enabled: boolean) => void | Promise<void>

export class AwayModeController {
  private state = inactiveAwayMode
  private readonly pending: Partial<Record<AwayOption, Promise<void>>> = {}
  private stopped = false

  constructor(private readonly apply: Record<AwayOption, ApplyOption>) {}

  get snapshot(): AwayMode {
    return this.state
  }

  // Preserve window request order per option without blocking unrelated changes.
  set(option: AwayOption, enabled: boolean): Promise<void> {
    const change = async () => {
      if (this.stopped) throw new Error('Workbench is shutting down')
      if (this.state[option] === enabled) return
      await this.apply[option](enabled)
      if (this.stopped) throw new Error('Workbench is shutting down')
      this.state = { ...this.state, [option]: enabled }
    }
    const previous = this.pending[option]
    const next = previous ? previous.then(change, change) : change()
    this.pending[option] = next
    return next
  }

  stop(): void {
    this.stopped = true
    this.state = inactiveAwayMode
  }
}

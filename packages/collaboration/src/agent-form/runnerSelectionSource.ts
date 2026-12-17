import type { RunnerSelection } from './runnerRouting'
import { registerRunnerSelectionHandler, type RunnerSelectionRequest } from '../runner-selection'

export interface PendingRunnerSelection {
  id: number
  request: RunnerSelectionRequest
  resolve(selection: RunnerSelection): void
  reject(error: Error): void
}

/** The native selection handler publishes its actual unresolved dialog queue. */
export function createRunnerSelectionSource() {
  const queue = new Map<number, PendingRunnerSelection>()
  const current = () => queue.values().next().value
  let sequence = 0
  let unregister: (() => void) | undefined
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach(listener => listener())
  return {
    getSnapshot: current,
    close(pending: PendingRunnerSelection) {
      if (current() === pending && queue.delete(pending.id)) publish()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (!unregister)
        unregister = registerRunnerSelectionHandler(
          request =>
            new Promise<RunnerSelection>((resolve, reject) => {
              if (!listeners.size) {
                reject(new Error('Runner selection dialog closed'))
                return
              }
              const id = ++sequence
              queue.set(id, { request, resolve, reject, id })
              if (queue.size === 1) publish()
            })
        )
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        unregister?.()
        unregister = undefined
        for (const item of queue.values()) item.reject(new Error('Runner selection dialog closed'))
        queue.clear()
      }
    },
  }
}

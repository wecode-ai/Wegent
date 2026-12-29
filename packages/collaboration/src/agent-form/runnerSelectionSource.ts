import type { RunnerSelection } from './runnerRouting'
import {
  registerRunnerSelectionHandler,
  requestRunnerSelection,
  type RunnerSelectionRequest,
} from '../runner-selection'

export interface PendingRunnerSelection {
  id: number
  request: RunnerSelectionRequest
  resolve(selection: RunnerSelection): void
  reject(error: Error): void
}

/** The native selection handler publishes its actual unresolved dialog queue. */
export function createRunnerSelectionSource(scope: 'global' | 'issue' = 'global') {
  const queue = new Map<number, PendingRunnerSelection>()
  const current = () => queue.values().next().value
  let sequence = 0
  let unregister: (() => void) | undefined
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach(listener => listener())
  const select = (request: RunnerSelectionRequest) =>
    new Promise<RunnerSelection>((resolve, reject) => {
      if (!listeners.size) {
        reject(new Error('Runner selection dialog closed'))
        return
      }
      const id = ++sequence
      queue.set(id, { request, resolve, reject, id })
      if (queue.size === 1) publish()
    })
  return {
    request(input: unknown) {
      const request = input as RunnerSelectionRequest
      if (
        !request?.execution_policy?.mode ||
        !request.model_policy?.mode ||
        (request.model_policy.mode === 'fixed' && !request.model_policy.model) ||
        !Array.isArray(request.environments) ||
        (!Array.isArray(request.cloud_models) && typeof request.cloud_models !== 'function')
      )
        throw new Error('Invalid runner selection request')
      return requestRunnerSelection(request, select)
    },
    getSnapshot: current,
    close(pending: PendingRunnerSelection) {
      if (current() === pending && queue.delete(pending.id)) publish()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (scope === 'global' && !unregister) unregister = registerRunnerSelectionHandler(select)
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

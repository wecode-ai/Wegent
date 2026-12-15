import {
  logRuntimeTaskCreateStage,
  runtimeSubscriberSources,
} from '@/lib/runtime-create-diagnostics'

export function createLifecycleProfiler<Args extends unknown[]>() {
  type Subscriber = (...args: Args) => void
  if (import.meta.env.VITE_WEWORK_E2E !== 'true') return (listener: Subscriber) => listener

  // Preserve listener identity for Set subscriptions without retaining detached panes.
  const profiled = new WeakMap<Subscriber, Subscriber>()
  return (listener: Subscriber): Subscriber => {
    const existing = profiled.get(listener)
    if (existing) return existing

    const registration = new Error()
    const notify = (...args: Args) => {
      const startedAt = performance.now()
      listener(...args)
      const durationMs = performance.now() - startedAt
      if (durationMs >= 16) {
        logRuntimeTaskCreateStage('runtime-slow-lifecycle-subscriber', {
          startedAt,
          durationMs,
          sources: runtimeSubscriberSources(registration),
        })
      }
    }
    profiled.set(listener, notify)
    return notify
  }
}

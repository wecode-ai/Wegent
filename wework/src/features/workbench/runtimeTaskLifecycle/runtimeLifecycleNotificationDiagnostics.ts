import {
  logRuntimeTaskCreateStage,
  runtimeSubscriberSources,
} from '@/lib/runtime-create-diagnostics'

type NotificationKind = 'global' | 'taskChanges' | 'keyed' | 'migrated'
const registrations = new WeakMap<object, string[]>()
const maximumSlowSubscribers = 8

export function registerRuntimeLifecycleSubscriber<Args extends unknown[]>(
  listener: (...args: Args) => void
): void {
  if (import.meta.env.VITE_WEWORK_E2E !== 'true' || registrations.has(listener)) return
  registrations.set(listener, runtimeSubscriberSources(new Error()))
}

export class RuntimeLifecycleNotificationDiagnostics {
  private readonly publicationStartedAt: number
  private readonly groups = {
    global: { count: 0, durationMs: 0 },
    taskChanges: { count: 0, durationMs: 0 },
    keyed: { count: 0, durationMs: 0 },
    migrated: { count: 0, durationMs: 0 },
  }
  private readonly slowSubscribers: {
    kind: NotificationKind
    offsetMs: number
    durationMs: number
    sources: string[]
  }[] = []

  constructor(publicationStartedAt: number) {
    this.publicationStartedAt = publicationStartedAt
  }

  notify<Args extends unknown[]>(
    kind: NotificationKind,
    listener: (...args: Args) => void,
    receiver: unknown,
    ...args: Args
  ): void {
    const startedAt = performance.now()
    listener.apply(receiver, args)
    const durationMs = performance.now() - startedAt
    const group = this.groups[kind]
    group.count++
    group.durationMs += durationMs
    if (durationMs >= 8) {
      const record = {
        kind,
        offsetMs: startedAt - this.publicationStartedAt,
        durationMs,
        sources: registrations.get(listener) ?? [],
      }
      if (this.slowSubscribers.length < maximumSlowSubscribers) {
        this.slowSubscribers.push(record)
      } else if (durationMs > this.slowSubscribers[maximumSlowSubscribers - 1].durationMs) {
        this.slowSubscribers[maximumSlowSubscribers - 1] = record
      } else return
      this.slowSubscribers.sort((left, right) => right.durationMs - left.durationMs)
    }
  }

  log(details: Record<string, unknown>, aliasReindexMs: number): void {
    logRuntimeTaskCreateStage('runtime-slow-lifecycle-publication', {
      ...details,
      aliasReindexMs,
      notificationGroups: this.groups,
      slowSubscribers: this.slowSubscribers,
    })
  }
}

import type { AsyncResourceSnapshot } from '@wegent/chat-core/async-resource'
import type { ProjectChatClient } from '@wegent/chat-core'
import type {
  StandInExecutorApi,
  ProjectCoordinationState,
  ProjectCoordinationProcessing,
} from '@/api/standIn'

export interface ProjectCoordinationSnapshot {
  state: ProjectCoordinationState
  mine: boolean
  processing?: ProjectCoordinationProcessing
  processingError?: unknown
}

/** Coordination ownership is available before its optional processing read settles. */
export function createProjectCoordinationResource(
  api: StandInExecutorApi,
  userId: number,
  deviceId: string,
  target: { projectId: string; projectStore: 'local' | 'cloud'; groupId: string },
  projectChatClient?: ProjectChatClient
) {
  let snapshot: AsyncResourceSnapshot<ProjectCoordinationSnapshot> = {
    status: 'idle',
    settled: false,
    data: undefined,
    error: undefined,
  }
  let generation = 0
  let reloadInProgress = false
  let reloadRequested = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let releaseChanges: (() => void) | undefined
  const listeners = new Set<() => void>()
  const publish = (next: typeof snapshot) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  const current = (revision: number) => generation === revision && listeners.size > 0
  const schedule = (revision: number) => {
    if (!current(revision)) return
    clearTimeout(timer)
    timer = setTimeout(() => void reload(), 5000)
  }
  const reload = async () => {
    clearTimeout(timer)
    if (!listeners.size) return
    const revision = ++generation
    reloadInProgress = true
    publish({ ...snapshot, status: 'loading' })
    if (!current(revision)) return
    try {
      const state = await api.projectCoordination(userId, deviceId, target)
      if (!current(revision)) return
      const mine =
        !!state.binding?.enabled &&
        state.binding.userId === userId &&
        (state.binding.deviceId === deviceId ||
          (target.projectStore === 'cloud' &&
            state.binding.deviceId === (await api.deviceIdentity(deviceId)).backendDeviceId))
      if (!current(revision)) return
      // Stop and takeover controls must not wait for processing diagnostics.
      publish({
        status: mine ? 'loading' : 'ready',
        settled: true,
        data: {
          state,
          mine,
          processing:
            mine && snapshot.data?.state.binding?.generation === state.binding?.generation
              ? snapshot.data?.processing
              : undefined,
        },
        error: undefined,
      })
      if (!mine || !current(revision)) return
      try {
        const processing = await api.projectProcessing(userId, deviceId, target)
        if (current(revision))
          publish({
            status: 'ready',
            settled: true,
            data: { state, mine, processing },
            error: undefined,
          })
      } catch (cause) {
        if (!current(revision)) return
        const processingError = cause ?? new Error('Processing read failed')
        publish({
          status: 'error',
          settled: true,
          data: { state, mine, processingError },
          error: processingError,
        })
      }
    } catch (error) {
      if (current(revision)) publish({ ...snapshot, status: 'error', settled: true, error })
    } finally {
      if (current(revision)) {
        reloadInProgress = false
        if (reloadRequested) {
          reloadRequested = false
          void reload()
        } else schedule(revision)
      }
    }
  }
  const subscribeToChanges = () => {
    if (target.projectStore !== 'cloud' || !projectChatClient?.subscribeLoopItemChanges) return
    let active = true
    let release: (() => void) | undefined
    void projectChatClient
      .subscribeLoopItemChanges(event => {
        if (
          !active ||
          event.projectId !== target.projectId ||
          event.reason !== 'project_coordination_dispatch'
        ) {
          return
        }
        if (reloadInProgress) reloadRequested = true
        else void reload()
      })
      .then(unsubscribe => {
        if (active) release = unsubscribe
        else unsubscribe()
      })
      .catch(error => {
        if (active) console.warn('[Wework] Coordination change subscription failed', error)
      })
    return () => {
      active = false
      release?.()
    }
  }
  const resource = {
    key: JSON.stringify([userId, deviceId, target]),
    getSnapshot: () => snapshot,
    hasSubscribers: () => listeners.size > 0,
    reload,
    async checkProcessing() {
      const revision = generation
      const processing = await api.projectProcessing(userId, deviceId, target, true)
      if (current(revision) && !reloadInProgress) {
        resource.update(data => data && { ...data, processing, processingError: undefined })
      }
    },
    update(
      change: (
        data: ProjectCoordinationSnapshot | undefined
      ) => ProjectCoordinationSnapshot | undefined
    ) {
      if (!listeners.size) return
      const revision = ++generation
      reloadInProgress = false
      reloadRequested = false
      clearTimeout(timer)
      publish({ status: 'ready', settled: true, data: change(snapshot.data), error: undefined })
      schedule(revision)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        releaseChanges = subscribeToChanges()
        if (snapshot.status !== 'ready') void reload()
        else schedule(generation)
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          releaseChanges?.()
          releaseChanges = undefined
          generation += 1
          reloadInProgress = false
          reloadRequested = false
          clearTimeout(timer)
        }
      }
    },
  }
  return resource
}

import { projectSelectionSession } from '@/features/todo/projectTaskSelectionState'
import {
  publishProjectSpaceTaskBindingChanged,
  type ProjectSpaceTaskBindingChange,
} from '@/features/todo/projectSpaceSelection'
import type { ProjectTaskRuntimeApi } from '@/features/workbench/projectTaskTracking'
import type { CloudLoopItem } from '@/api/deliveries'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeTaskAddress } from '@/types/api'
import type {
  PendingAutoJoinResolution,
  PendingTodoBinding,
  BoundProjectSpaceContextUpdate,
} from './workbenchCloudProjectContextModel'
import { runtimeTaskKey, runtimeContextAddress } from './workbenchCloudProjectContextModel'
import { projectSpaceKey, projectSpaceRef } from '@/features/todo/projectSpaceSelection'

const identities = new WeakMap<object, number>()
let sequence = 0
const identity = (value: object | undefined) => {
  if (!value) return null
  let key = identities.get(value)
  if (key === undefined) {
    key = ++sequence
    identities.set(value, key)
  }
  return key
}
function createPendingBindings() {
  const panes = new Map<string, PendingTodoBinding>()
  const tasks = new Map<string, PendingTodoBinding>()
  const deferredAutoJoins = new Map<string, PendingAutoJoinResolution>()
  const bindingErrors = new Map<string, string>()
  const bindingErrorListeners = new Map<string, Set<() => void>>()
  const listeners = new Set<(update: BoundProjectSpaceContextUpdate) => void>()
  const restoreListeners = new Set<(binding: PendingTodoBinding) => void>()
  let publication: ProjectSpaceTaskBindingChange | null = null
  const setBindingError = (key: string, message: string | null) => {
    if ((bindingErrors.get(key) ?? null) === message) return
    if (message === null) bindingErrors.delete(key)
    else bindingErrors.set(key, message)
    bindingErrorListeners.get(key)?.forEach(listener => listener())
  }
  const discardDeferredBinding = (key: string, keepObserver: boolean) => {
    const pending = deferredAutoJoins.get(key)
    if (!pending) return
    // An explicitly associated primary pane can still provide the catalog for its peers.
    if (!keepObserver || pending.observerTaskKey !== key) deferredAutoJoins.delete(key)
    if (pending.target && runtimeTaskKey(pending.target) === key) {
      pending.target = null
      pending.primaryBindingCancelled = true
    }
    pending.parallelTracking.delete(key)
  }
  const publishBound = (update: BoundProjectSpaceContextUpdate) => {
    const key = runtimeTaskKey(update.task)
    discardDeferredBinding(key, true)
    setBindingError(key, null)
    // Commit the selection even if its pane closed while the write was pending.
    const change: ProjectSpaceTaskBindingChange = {
      task: runtimeContextAddress(update.task),
      project: projectSpaceRef(update.project),
      type: 'bound',
      itemId: update.item.id,
    }
    publication = change
    try {
      publishProjectSpaceTaskBindingChanged(change)
    } finally {
      publication = null
    }
    listeners.forEach(listener => listener(update))
  }
  const operations = new WeakMap<ProjectTaskRuntimeApi, Map<string, Promise<CloudLoopItem>>>()
  const clear = (binding: PendingTodoBinding) => {
    if (panes.get(binding.paneKey) === binding) panes.delete(binding.paneKey)
    if (binding.target && tasks.get(runtimeTaskKey(binding.target)) === binding)
      tasks.delete(runtimeTaskKey(binding.target))
  }
  const explicitBindings = new Map<string, Promise<CloudLoopItem>>()
  async function bind(
    binding: PendingTodoBinding,
    task: RuntimeTaskAddress,
    api: ProjectTaskRuntimeApi,
    title: string
  ) {
    let pending = operations.get(api)
    if (!pending) {
      pending = new Map()
      operations.set(api, pending)
    }
    const session = projectSelectionSession()
    const key = JSON.stringify([
      session,
      runtimeTaskKey(task),
      projectSpaceKey(projectSpaceRef(binding.project)),
      binding.item?.id,
    ])
    const existing = pending.get(key)
    if (existing) return existing
    const request = (async () => {
      const item = binding.item
        ? (await api.bindTask(binding.item.id, task, title), binding.item)
        : (await api.trackProjectTask(binding.project.id, task, title, binding.description)).item
      clear(binding)
      const update = { task, project: binding.project, item }
      if (session === projectSelectionSession()) publishBound(update)
      return item
    })()
    pending.set(key, request)
    try {
      return await request
    } finally {
      if (pending.get(key) === request) pending.delete(key)
    }
  }
  return {
    setBindingError,
    getBindingError(key: string | null) {
      return key ? (bindingErrors.get(key) ?? null) : null
    },
    subscribeBindingError(key: string | null, listener: () => void) {
      if (!key) return () => {}
      let subscribers = bindingErrorListeners.get(key)
      if (!subscribers) {
        subscribers = new Set()
        bindingErrorListeners.set(key, subscribers)
      }
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
        if (!subscribers.size) bindingErrorListeners.delete(key)
      }
    },
    getPublication: () => publication,
    get(task: RuntimeTaskAddress | null, paneKey: string) {
      return task ? (tasks.get(runtimeTaskKey(task)) ?? null) : (panes.get(paneKey) ?? null)
    },
    store(binding: PendingTodoBinding, previous?: PendingTodoBinding) {
      if (binding.target) {
        tasks.set(runtimeTaskKey(binding.target), binding)
        if (panes.get(binding.paneKey) === (previous ?? binding)) panes.delete(binding.paneKey)
      } else panes.set(binding.paneKey, binding)
      return binding
    },
    /**
     * Gives a selection back to its blank pane, which can already be mounted again.
     * A project or issue the user chose there since the submission wins.
     */
    restore(binding: PendingTodoBinding) {
      const current = panes.get(binding.paneKey)
      if (current && !current.automatic) return
      const restored = { ...binding, target: null, description: '' }
      panes.set(restored.paneKey, restored)
      restoreListeners.forEach(listener => listener(restored))
    },
    subscribeRestored(listener: (binding: PendingTodoBinding) => void) {
      restoreListeners.add(listener)
      return () => {
        restoreListeners.delete(listener)
      }
    },
    clear,
    getDeferredAutoJoin(task: RuntimeTaskAddress) {
      return deferredAutoJoins.get(runtimeTaskKey(task))
    },
    storeDeferredAutoJoin(task: RuntimeTaskAddress, pending: PendingAutoJoinResolution) {
      deferredAutoJoins.set(runtimeTaskKey(task), pending)
    },
    clearDeferredAutoJoin(key: string, pending: PendingAutoJoinResolution) {
      if (deferredAutoJoins.get(key) === pending) deferredAutoJoins.delete(key)
    },
    discardDeferredAutoJoin(address: RuntimeTaskAddress) {
      const key = runtimeTaskKey(address)
      setBindingError(key, null)
      tasks.delete(key)
      discardDeferredBinding(key, false)
    },
    has(task: RuntimeTaskAddress) {
      return tasks.has(runtimeTaskKey(task))
    },
    subscribe(listener: (update: BoundProjectSpaceContextUpdate) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    bind(
      binding: PendingTodoBinding,
      task: RuntimeTaskAddress,
      api: ProjectTaskRuntimeApi,
      title: string
    ) {
      const key = runtimeTaskKey(task)
      const explicit = explicitBindings.get(key)
      if (!explicit) return bind(binding, task, api, title)
      return explicit.then(
        () => clear(binding),
        () => {
          if (tasks.get(key) === binding) return bind(binding, task, api, title)
        }
      )
    },
    async bindExplicit(
      binding: PendingTodoBinding,
      task: RuntimeTaskAddress,
      api: ProjectTaskRuntimeApi,
      title: string
    ) {
      const key = runtimeTaskKey(task)
      const request = bind(binding, task, api, title)
      explicitBindings.set(key, request)
      try {
        return await request
      } finally {
        if (explicitBindings.get(key) === request) explicitBindings.delete(key)
      }
    },
  }
}
const registries = new Map<string, ReturnType<typeof createPendingBindings>>()
export function workbenchCloudProjectPendingBindings(
  userId: number | undefined,
  services: WorkbenchServices | undefined
) {
  const key = JSON.stringify([
    userId,
    identity(services?.deliveryApi),
    identity(services?.projectSpaceApis?.local),
    identity(services?.projectSpaceApis?.cloud),
    identity(services?.workspaceRuntimePort),
  ])
  let registry = registries.get(key)
  if (!registry) {
    registry = createPendingBindings()
    registries.set(key, registry)
  }
  return registry
}
export type WorkbenchCloudPendingBindings = ReturnType<typeof createPendingBindings>

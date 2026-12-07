import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { CloudProject } from '@/api/deliveries'
import {
  isDefaultWorkItemProject,
  projectSpaceKey,
  projectSpaceRef,
  type ProjectSpaceApi,
} from '@/features/todo/projectSpaceSelection'

const EMPTY_PROJECTS: CloudProject[] = []

function createProjectsStore(
  apis: ProjectSpaceApi[],
  initial = new Map<ProjectSpaceApi, CloudProject[]>()
) {
  const resources = new Map(
    apis.map(api => [
      api,
      createAsyncResource(
        'project-space-projects',
        () => api.listCloudProjects().then(result => result.items),
        { initialData: initial.get(api) ?? EMPTY_PROJECTS }
      ),
    ])
  )
  let snapshot = {
    items: new Map(apis.map(api => [api, initial.get(api) ?? EMPTY_PROJECTS])),
    settled: new Set<ProjectSpaceApi>(),
    failed: new Map<ProjectSpaceApi, object>(),
  }
  const listeners = new Set<() => void>()
  let disconnect: Array<() => void> = []
  const publish = () => {
    const next = new Map<ProjectSpaceApi, CloudProject[]>()
    let settled = new Set<ProjectSpaceApi>()
    let failed = new Map<ProjectSpaceApi, object>()
    for (const [api, resource] of resources) {
      const result = resource.getSnapshot()
      const { status, data } = result
      next.set(api, data ?? EMPTY_PROJECTS)
      if (status === 'ready' || status === 'error') settled.add(api)
      if (status === 'error') failed.set(api, result)
    }
    if (
      snapshot.settled.size === settled.size &&
      [...settled].every(api => snapshot.settled.has(api))
    )
      settled = snapshot.settled
    if (
      snapshot.failed.size === failed.size &&
      [...failed].every(([api, result]) => snapshot.failed.get(api) === result)
    )
      failed = snapshot.failed
    const items = [...next].every(([api, projects]) => snapshot.items.get(api) === projects)
      ? snapshot.items
      : next
    if (items === snapshot.items && settled === snapshot.settled && failed === snapshot.failed)
      return
    snapshot = { items, settled, failed }
    listeners.forEach(listener => listener())
  }
  return {
    apis,
    getSnapshot: () => snapshot,
    retryFailed(contributors = apis) {
      for (const api of contributors) {
        if (snapshot.failed.has(api)) void resources.get(api)?.reload()
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1)
        disconnect = [...resources.values()].map(resource => {
          const stop = resource.subscribe(publish)
          if (resource.getSnapshot().status === 'ready') void resource.reload()
          return stop
        })
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          disconnect.forEach(stop => stop())
          disconnect = []
        }
      }
    },
  }
}
const noSubscription = () => () => {}

export function useProjectSpaceProjects(active: boolean, apis: ProjectSpaceApi[], scope?: unknown) {
  const owners = [...new Set(apis)]
  const [owner, setOwner] = useState(() => ({ scope, store: createProjectsStore(owners) }))
  const store = owner.store
  if (!Object.is(owner.scope, scope)) setOwner({ scope, store: createProjectsStore(owners) })
  else if (store.apis.length !== owners.length || owners.some(api => !store.apis.includes(api)))
    setOwner({ scope, store: createProjectsStore(owners, store.getSnapshot().items) })
  const subscribe = useCallback(
    (listener: () => void) => (active ? store.subscribe(listener) : noSubscription()),
    [active, store]
  )
  const { items, settled, failed } = useSyncExternalStore(
    subscribe,
    store.getSnapshot,
    store.getSnapshot
  )
  const catalog = useMemo(() => {
    const visible = new Map<string, CloudProject>()
    const byKey = new Map<string, CloudProject>()
    let defaultProject: CloudProject | null = null
    for (const api of apis) {
      const current = settled.has(api) && !failed.has(api)
      for (const project of items.get(api) ?? []) {
        const key = projectSpaceKey(projectSpaceRef(project))
        if (!visible.has(key)) visible.set(key, project)
        if (!current || byKey.has(key)) continue
        byKey.set(key, project)
        if (!defaultProject && isDefaultWorkItemProject(project)) defaultProject = project
      }
    }
    return { projects: [...visible.values()], byKey, defaultProject }
  }, [apis, items, settled, failed])
  return {
    ...catalog,
    settled,
    failed,
    complete: settled.size === owners.length,
    retryFailed: store.retryFailed,
  }
}

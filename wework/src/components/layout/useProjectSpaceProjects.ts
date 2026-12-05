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
  }
  const listeners = new Set<() => void>()
  let disconnect: Array<() => void> = []
  const publish = () => {
    const next = new Map(
      [...resources].map(([api, resource]) => [
        api,
        resource.getSnapshot().status === 'error'
          ? EMPTY_PROJECTS
          : (resource.getSnapshot().data ?? EMPTY_PROJECTS),
      ])
    )
    let settled = new Set(
      [...resources].flatMap(([api, resource]) => {
        const { status } = resource.getSnapshot()
        return status === 'ready' || status === 'error' ? [api] : []
      })
    )
    if (
      snapshot.settled.size === settled.size &&
      [...settled].every(api => snapshot.settled.has(api))
    )
      settled = snapshot.settled
    const items = [...next].every(([api, projects]) => snapshot.items.get(api) === projects)
      ? snapshot.items
      : next
    if (items === snapshot.items && settled === snapshot.settled) return
    snapshot = { items, settled }
    listeners.forEach(listener => listener())
  }
  return {
    apis,
    getSnapshot: () => snapshot,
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
  const { items, settled } = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
  const catalog = useMemo(() => {
    const byKey = new Map<string, CloudProject>()
    let defaultProject: CloudProject | null = null
    for (const api of apis) {
      for (const project of items.get(api) ?? []) {
        const key = projectSpaceKey(projectSpaceRef(project))
        if (byKey.has(key)) continue
        byKey.set(key, project)
        if (!defaultProject && isDefaultWorkItemProject(project)) defaultProject = project
      }
    }
    return { projects: [...byKey.values()], byKey, defaultProject }
  }, [apis, items])
  return { ...catalog, settled, complete: owners.length > 0 && settled.size === owners.length }
}

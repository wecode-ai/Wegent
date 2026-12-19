import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { dequal } from 'dequal'
import type { StandInIdentity } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { runtimeProjectKey, runtimeProjectToProject } from '@/lib/runtime-project'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import type { RuntimeWorkListResponse } from '@/types/api'

type RuntimeWorkApi = NonNullable<WorkbenchServices['runtimeWorkApi']>

type NormalizedStandInWorkspace = {
  projectKey: string
  executionMode: 'current_workspace' | 'git_worktree'
  branch: string | null
} | null

export function normalizeStandInWorkspace(
  workspace: StandInIdentity['workspace']
): NormalizedStandInWorkspace {
  if (!workspace) return null
  return {
    projectKey: workspace.projectKey.trim(),
    executionMode: workspace.executionMode,
    branch: workspace.executionMode === 'git_worktree' ? workspace.branch?.trim() || null : null,
  }
}

export function hasStandInWorkspaceChange(
  next: StandInIdentity['workspace'],
  previous: StandInIdentity['workspace'],
  nextDeviceId?: string,
  previousDeviceId?: string
): boolean {
  const normalizedNext = normalizeStandInWorkspace(next)
  const normalizedPrevious = normalizeStandInWorkspace(previous)
  if (!dequal(normalizedNext, normalizedPrevious)) return true
  return Boolean(
    normalizedNext && nextDeviceId && previousDeviceId && nextDeviceId !== previousDeviceId
  )
}

export function standInProjectWorkspace(
  project: RuntimeWorkListResponse['projects'][number],
  deviceId: string
) {
  return project.deviceWorkspaces.find(
    workspace =>
      workspace.deviceId === deviceId &&
      workspace.available &&
      workspace.workspaceKind !== 'chat' &&
      workspace.workspaceSource !== 'remote'
  )
}

export interface StandInDeviceProjectInfo {
  name: string
  workspacePath?: string
  deviceName?: string
}

function findLocalDeviceProjectWorkspace(
  project: RuntimeWorkListResponse['projects'][number],
  deviceId: string
) {
  return project.deviceWorkspaces.find(
    workspace =>
      workspace.deviceId === deviceId &&
      workspace.workspaceKind !== 'chat' &&
      workspace.workspaceSource !== 'remote'
  )
}

export function indexStandInDeviceProjects(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  deviceId: string
): Map<string, StandInDeviceProjectInfo> {
  const projects = new Map<string, StandInDeviceProjectInfo>()
  if (!runtimeWork || !deviceId) return projects
  for (const row of runtimeWork.projects) {
    const workspace = findLocalDeviceProjectWorkspace(row, deviceId)
    if (!workspace) continue
    const key = runtimeProjectKey(row.project)
    if (key) {
      projects.set(key, {
        name: runtimeProjectToProject(row).name,
        workspacePath: workspace.workspacePath?.trim() || undefined,
        deviceName: workspace.deviceName?.trim() || undefined,
      })
    }
  }
  return projects
}

export type StandInDeviceProjectLookup = readonly [deviceId: string, projectKeys: readonly string[]]

interface StandInFetchedDeviceProjects {
  projects: ReadonlyMap<string, StandInDeviceProjectInfo>
  fetchedForInitial: RuntimeWorkListResponse | null | undefined
}

interface StandInDeviceProjectsSnapshot {
  byDevice: ReadonlyMap<string, StandInFetchedDeviceProjects>
  errors: ReadonlyMap<string, string>
  retrying: ReadonlySet<string>
}

const IDLE_DEVICE_PROJECTS_SNAPSHOT: StandInDeviceProjectsSnapshot = {
  byDevice: new Map(),
  errors: new Map(),
  retrying: new Set(),
}

function createStandInDeviceProjectsStore(
  api: RuntimeWorkApi,
  deviceIds: readonly string[],
  initialAtCreate: RuntimeWorkListResponse | null | undefined
) {
  let snapshot: StandInDeviceProjectsSnapshot = {
    byDevice: new Map(),
    errors: new Map(),
    retrying: new Set(),
  }
  let started = false
  let active = false
  const deviceGenerations = new Map<string, number>()
  const pending = new Set<string>()
  const retrying = new Set<string>()
  const byDevice = new Map<string, StandInFetchedDeviceProjects>()
  const errors = new Map<string, string>()
  const listeners = new Set<() => void>()

  const publish = () => {
    snapshot = {
      byDevice: new Map(byDevice),
      errors: new Map(errors),
      retrying: new Set(retrying),
    }
    listeners.forEach(listener => listener())
  }

  const fetchDevices = (
    ids: readonly string[],
    fetchedForInitial: RuntimeWorkListResponse | null | undefined,
    isRetry = false
  ) => {
    if (ids.length === 0) return
    let changed = false
    for (const id of ids) {
      pending.add(id)
      if (isRetry) {
        if (!retrying.has(id)) {
          retrying.add(id)
          changed = true
        }
      } else if (errors.delete(id)) {
        changed = true
      }
    }
    if (changed) publish()
    for (const id of ids) {
      const generation = (deviceGenerations.get(id) ?? 0) + 1
      deviceGenerations.set(id, generation)
      void api.listRuntimeWork({ deviceId: id }).then(
        data => {
          if (!active || deviceGenerations.get(id) !== generation) return
          pending.delete(id)
          retrying.delete(id)
          errors.delete(id)
          byDevice.set(id, {
            projects: indexStandInDeviceProjects(data, id),
            fetchedForInitial,
          })
          publish()
        },
        cause => {
          if (!active || deviceGenerations.get(id) !== generation) return
          pending.delete(id)
          retrying.delete(id)
          errors.set(id, getStandInErrorMessage(cause, 'load_environment_failed'))
          reportStandInError('load_environment', cause, id)
          publish()
        }
      )
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      active = true
      if (!started) {
        started = true
        fetchDevices(deviceIds, initialAtCreate)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          active = false
          for (const id of pending) {
            deviceGenerations.set(id, (deviceGenerations.get(id) ?? 0) + 1)
          }
          if (pending.size > 0) {
            started = false
            pending.clear()
            retrying.clear()
          }
        }
      }
    },
    retryFailed(currentInitial: RuntimeWorkListResponse | null | undefined) {
      if (!active) return
      const retryIds = [...errors.keys()].filter(id => !pending.has(id))
      if (retryIds.length > 0) fetchDevices(retryIds, currentInitial, true)
    },
  }
}

/** Resolve local project names per target execution device without cross-device collisions. */
export function useStandInDeviceProjects(
  api: RuntimeWorkApi | undefined,
  lookups: readonly StandInDeviceProjectLookup[],
  initialRuntimeWork?: RuntimeWorkListResponse | null,
  requestScopeKey?: string
): {
  projects: ReadonlyMap<string, ReadonlyMap<string, StandInDeviceProjectInfo>>
  error: string | null
  retrying: boolean
  retry(): void
} {
  const lookupKey = lookups.map(([id, keys]) => `${id}\x1f${keys.join('\x1e')}`).join('\0')
  const parsedLookups = useMemo(
    () =>
      lookupKey
        ? lookupKey.split('\0').map(entry => {
            const [id, keys] = entry.split('\x1f')
            return [id, keys ? keys.split('\x1e') : []] as const
          })
        : [],
    [lookupKey]
  )
  const initialByDevice = useMemo(() => {
    const map = new Map<string, Map<string, StandInDeviceProjectInfo>>()
    for (const [id] of parsedLookups) {
      const projects = indexStandInDeviceProjects(initialRuntimeWork, id)
      if (projects.size > 0) map.set(id, projects)
    }
    return map
  }, [parsedLookups, initialRuntimeWork])
  const missingRequestKey = useMemo(() => {
    const missingEntries: string[] = []
    for (const [id, keys] of parsedLookups) {
      const cached = initialByDevice.get(id)
      const missingKeys = cached ? keys.filter(key => !cached.has(key)) : keys
      if (!cached || missingKeys.length > 0) {
        missingEntries.push(`${id}\x1f${missingKeys.join('\x1e')}`)
      }
    }
    if (missingEntries.length === 0) return ''
    return `${requestScopeKey ?? ''}\x1d${missingEntries.join('\0')}`
  }, [parsedLookups, initialByDevice, requestScopeKey])
  const store = useMemo(() => {
    if (!api || !missingRequestKey) return null
    const payload = missingRequestKey.slice(missingRequestKey.indexOf('\x1d') + 1)
    const ids = payload.split('\0').map(entry => entry.split('\x1f')[0])
    return createStandInDeviceProjectsStore(api, ids, initialRuntimeWork)
    // Intentionally capture the initialRuntimeWork reference active when this request starts
    // without re-creating the store on unrelated initialRuntimeWork updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, missingRequestKey])
  const snapshot = useSyncExternalStore(
    store ? store.subscribe : subscribeIdleResource,
    store ? store.getSnapshot : () => IDLE_DEVICE_PROJECTS_SNAPSHOT,
    () => IDLE_DEVICE_PROJECTS_SNAPSHOT
  )
  const projects = useMemo(() => {
    if (snapshot.byDevice.size === 0) return initialByDevice
    const merged = new Map<string, ReadonlyMap<string, StandInDeviceProjectInfo>>(initialByDevice)
    for (const [id, entry] of snapshot.byDevice) {
      const fetchedIsNewer = entry.fetchedForInitial === initialRuntimeWork
      const existing = merged.get(id)
      if (!existing) {
        merged.set(id, entry.projects)
        continue
      }
      const combined = new Map<string, StandInDeviceProjectInfo>(existing)
      for (const [key, info] of entry.projects) {
        if (fetchedIsNewer || !combined.has(key)) combined.set(key, info)
      }
      merged.set(id, combined)
    }
    return merged
  }, [initialByDevice, initialRuntimeWork, snapshot])
  const error = useMemo(() => {
    for (const message of snapshot.errors.values()) return message
    return null
  }, [snapshot.errors])
  const retrying = snapshot.retrying.size > 0
  const retry = useCallback(() => {
    store?.retryFailed(initialRuntimeWork)
  }, [store, initialRuntimeWork])
  return { projects, error, retrying, retry }
}

/** Keep environment reads and recovery independent of editable personal settings. */
export function useStandInRuntimeWork(
  api: RuntimeWorkApi | undefined,
  deviceId: string | undefined,
  enabled = true
) {
  const resource = useMemo(
    () =>
      api && deviceId
        ? createAsyncResource(deviceId, () => api.listRuntimeWork({ deviceId }), {
            failure: cause => reportStandInError('load_environment', cause, deviceId),
          })
        : null,
    [api, deviceId]
  )
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled || !resource) return () => {}
      const unsubscribe = resource.subscribe(listener)
      if (resource.getSnapshot().status === 'ready') void resource.reload()
      return unsubscribe
    },
    [enabled, resource]
  )
  const snapshot = useSyncExternalStore(
    subscribe,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const retryRuntimeWork = useCallback(() => {
    if (enabled) void resource?.reload()
  }, [enabled, resource])
  return {
    runtimeWork: snapshot.data ?? null,
    runtimeError:
      snapshot.error === undefined
        ? null
        : getStandInErrorMessage(snapshot.error, 'load_environment_failed'),
    retryRuntimeWork,
  }
}

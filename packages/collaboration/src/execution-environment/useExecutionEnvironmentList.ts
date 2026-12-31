// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useSyncExternalStore } from 'react'

import { useDocumentEvent, useWindowEvent } from '../dom-events'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationExecutionEnvironment } from '../types'

type Environment = CollaborationExecutionEnvironment
type Source = 'project' | 'workspace' | 'device-local' | 'device-cloud'
type Snapshot = {
  items: Environment[] | undefined
  refreshing: boolean
  error: unknown
}

function createList(load: () => Promise<Environment[]>) {
  let snapshot: Snapshot = { items: undefined, refreshing: false, error: null }
  let pending: Promise<void> | undefined
  let revision = 0
  let refreshKey: string | undefined
  const listeners = new Set<() => void>()
  const publish = (next: Snapshot) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  return {
    getSnapshot: () => snapshot,
    observed: () => listeners.size > 0,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh(key?: string) {
      if (pending && key === refreshKey) return pending
      refreshKey = key
      const current = ++revision
      publish({ ...snapshot, refreshing: true, error: null })
      pending = Promise.resolve()
        .then(load)
        .then(
          items => {
            if (revision === current) publish({ items, refreshing: false, error: null })
          },
          error => {
            if (revision === current) publish({ ...snapshot, refreshing: false, error })
          }
        )
        .finally(() => {
          if (revision === current) pending = undefined
        })
      return pending
    },
    update(change: (items: Environment[]) => Environment[]) {
      // Successful mutations supersede an older list response, including an in-flight refresh.
      revision++
      pending = undefined
      publish({
        items: change(snapshot.items ?? []),
        refreshing: false,
        error: null,
      })
    },
  }
}

// Device loaders preserve session identity across composed and project-scoped APIs.
// Lists survive panel remounts, never account/API changes.
const sessions = new WeakMap<object, Map<string, ReturnType<typeof createList>>>()

function listKey(source: Source, id: string) {
  return JSON.stringify([source, id])
}

// Readiness and a visible settings panel observe the same project. Share
// their pending read without retaining lists for every visited board.
export async function readProjectEnvironments(api: SharedWorkspaceApi, id: string) {
  const list = sessions.get(api)?.get(listKey('project', id))
  if (!list?.observed()) return api.projects.listExecutionEnvironments(id)
  await list.refresh()
  const { items, error } = list.getSnapshot()
  if (error || !items) throw error ?? new Error('Project device list unavailable')
  return items
}

function listFor(api: SharedWorkspaceApi, source: Source, id: string) {
  const session =
    (source === 'device-local'
      ? api.resources?.devices.local
      : source === 'device-cloud'
        ? api.resources?.devices.cloud
        : undefined) ?? api
  let lists = sessions.get(session)
  if (!lists) {
    lists = new Map()
    sessions.set(session, lists)
  }
  const key = listKey(source, id)
  let list = lists.get(key)
  if (!list) {
    list = createList(async () => {
      if (source === 'device-local') return api.resources?.devices.local?.() ?? []
      if (source === 'device-cloud') return api.resources?.devices.cloud?.() ?? []
      if (source === 'project') return api.projects.listExecutionEnvironments(id)
      return api.workspaces?.listExecutionEnvironments(id) ?? []
    })
    lists.set(key, list)
  }
  return list
}

export function useExecutionEnvironmentList(
  api: SharedWorkspaceApi,
  source: Source,
  id: string,
  enabled = true,
  refreshKey?: string
) {
  const list = useMemo(() => listFor(api, source, id), [api, source, id])
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribe = list.subscribe(listener)
      if (enabled) void list.refresh(refreshKey)
      return unsubscribe
    },
    [list, enabled, refreshKey]
  )
  const snapshot = useSyncExternalStore(subscribe, list.getSnapshot, list.getSnapshot)
  const refresh = useCallback(() => list.refresh(refreshKey), [list, refreshKey])
  return {
    ...snapshot,
    loading: enabled && snapshot.items === undefined && !snapshot.error,
    refresh,
    update: list.update,
  }
}

// Account grants can change in another window. Refresh only the lists on
// the active cloud settings page. The list coalesces overlapping requests.
export function useEnvironmentSettingsLists(
  api: SharedWorkspaceApi,
  scope: {
    id: string
    workspace: boolean
    parentId?: string
    local: boolean
    showPersonal: boolean
  }
) {
  const { id, workspace, parentId, local, showPersonal } = scope
  const needsParent = !workspace && !local && Boolean(parentId)
  const assigned = useExecutionEnvironmentList(api, workspace ? 'workspace' : 'project', id)
  const shared = useExecutionEnvironmentList(api, 'workspace', parentId ?? '', needsParent)
  const personal = useExecutionEnvironmentList(
    api,
    local ? 'device-local' : 'device-cloud',
    '',
    showPersonal
  )
  const refreshGrants = () => {
    if (document.visibilityState !== 'visible') return
    void assigned.refresh()
    if (needsParent) void shared.refresh()
    if (showPersonal) void personal.refresh()
  }
  useWindowEvent('focus', refreshGrants, { enabled: !local })
  useDocumentEvent('visibilitychange', refreshGrants, { enabled: !local })
  return { assigned, shared, personal, requireWorkspaceSharing: needsParent }
}

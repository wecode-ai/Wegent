import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { SitesApi } from '@/api/sites'
import type { PluginAccessTarget } from '@/types/api'
import { useMemo, useSyncExternalStore } from 'react'

type Search<T> = (query: string, signal: AbortSignal) => Promise<T[]>

function useDirectoryResults<T>(query: string, search?: Search<T>) {
  const resource = useMemo(
    () =>
      query && search
        ? createAsyncResource(query, signal => search(query, signal), {
            delayMs: 180,
            refreshOnSubscribe: true,
          })
        : undefined,
    [query, search]
  )
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return {
    items: snapshot.data,
    pending: Boolean(resource && (snapshot.status === 'idle' || snapshot.status === 'loading')),
    retry: snapshot.status === 'error' ? resource?.reload : undefined,
  }
}

export function useSiteAccessSearch(query: string, api: SitesApi, departmentSharing: boolean) {
  const normalized = query.trim()
  const users = useDirectoryResults(normalized, api.searchUsers)
  const groups = useDirectoryResults(
    normalized,
    departmentSharing ? api.searchAccessDepartments : undefined
  )
  const targets = useMemo(() => {
    const results = new Map<string, { target: PluginAccessTarget; path?: string }>()
    for (const user of users.items ?? []) {
      const entityId = String(user.id)
      results.set('user:' + entityId, {
        target: { entityType: 'user', entityId, displayName: user.user_name },
      })
    }
    for (const group of groups.items ?? []) {
      const entityId = String(group.id)
      const entityType = group.entity_type ?? 'namespace'
      results.set(entityType + ':' + entityId, {
        target: {
          entityType,
          entityId,
          displayName: group.display_name || group.name,
        },
        path: group.name,
      })
    }
    return results
  }, [users.items, groups.items])
  return { targets, users, groups }
}

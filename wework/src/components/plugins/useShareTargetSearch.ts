import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { ShareDirectory } from '@/api/shareDirectory'
import type { PluginAccessTarget } from '@/types/api'
import { useMemo, useSyncExternalStore } from 'react'

type Search<T> = (query: string, signal: AbortSignal) => Promise<T[]>

export interface ShareSearchProps {
  searchUsers: ShareDirectory['searchUsers']
  searchGroups?: ShareDirectory['searchGroups']
}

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

export function useShareTargetSearch(
  query: string,
  { searchUsers, searchGroups }: ShareSearchProps
) {
  const normalized = query.trim()
  const users = useDirectoryResults(normalized, searchUsers)
  const groups = useDirectoryResults(normalized, searchGroups)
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
      results.set('namespace:' + entityId, {
        target: {
          entityType: 'namespace',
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

export function shareTargetLabel(type: PluginAccessTarget['entityType'], id: string, name: string) {
  return type === 'namespace' ? name + ' · #' + id : name
}

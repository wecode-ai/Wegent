import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { PluginShareGroupSearchItem, PluginShareUserSearchItem } from '@/api/plugins'
import type { PluginAccessTarget } from '@/types/api'
import { useMemo, useSyncExternalStore } from 'react'

type Search<T> = (query: string, signal: AbortSignal) => Promise<T[]>

export function useShareTargetSearch(
  query: string,
  searchUsers: Search<PluginShareUserSearchItem>,
  searchGroups?: Search<PluginShareGroupSearchItem>
) {
  const normalized = query.trim()
  const resource = useMemo(
    () =>
      createAsyncResource(
        normalized,
        async signal => {
          const [users, groups] = await Promise.all([
            searchUsers(normalized, signal),
            searchGroups?.(normalized, signal) ?? [],
          ])
          const targets: PluginAccessTarget[] = [
            ...users.map(user => ({
              entityType: 'user' as const,
              entityId: String(user.id),
              displayName: user.user_name,
            })),
            ...groups.map(group => ({
              entityType: 'namespace' as const,
              entityId: String(group.id),
              displayName: group.display_name || group.name,
            })),
          ]
          return new Map(targets.map(target => [shareTargetKey(target), target]))
        },
        { delayMs: 180, refreshOnSubscribe: true }
      ),
    [normalized, searchUsers, searchGroups]
  )
  const result = useSyncExternalStore(
    normalized ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  return { result, retry: resource.reload }
}

export function shareTargetKey(target: PluginAccessTarget): string {
  return `${target.entityType}:${target.entityId}`
}

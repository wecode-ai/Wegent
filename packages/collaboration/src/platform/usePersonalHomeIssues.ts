import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import {
  createPersonalHomeIssuesSource,
  type PersonalHomeIssueOrder,
  type PersonalHomeIssueSource,
  type PersonalHomeCreationNotice,
  type SubscribePersonalIssueChanges,
} from './personalHomeIssuesSource'
export type { PersonalHomeIssueOrder } from './personalHomeIssuesSource'
const subscribeInactive = () => () => undefined

/** Each store publishes one bounded page independently; cards never fetch their own context. */
export function usePersonalHomeIssues<Source extends PersonalHomeIssueSource>(
  sources: Source[],
  active: boolean,
  assignedOnly: boolean,
  includeCompleted: boolean,
  viewerIds: readonly (string | number)[],
  order: PersonalHomeIssueOrder = 'attention',
  scope: 'assigned' | 'created' | 'participating' = assignedOnly ? 'assigned' : 'participating',
  creation?: PersonalHomeCreationNotice,
  subscribeChanges?: SubscribePersonalIssueChanges
) {
  type SourceSnapshot = ReturnType<
    ReturnType<typeof createPersonalHomeIssuesSource<Source>>['getSnapshot']
  >
  const queryKey = JSON.stringify([scope, includeCompleted, viewerIds, order])
  const [owner, setOwner] = useState(() => ({
    sources: [...sources],
    queryKey,
    cache: new Map<string, SourceSnapshot>(),
    source: createPersonalHomeIssuesSource(
      sources,
      { scope, includeCompleted, viewerIds: [...viewerIds], order },
      undefined,
      subscribeChanges
    ),
  }))
  const sourcesChanged =
    owner.sources.length !== sources.length ||
    owner.sources.some((api, index) => api !== sources[index])
  if (owner.queryKey !== queryKey || sourcesChanged) {
    const previous = owner.source.getSnapshot()
    const nextCache = sourcesChanged
      ? new Map<string, SourceSnapshot>()
      : new Map<string, SourceSnapshot>(owner.cache)
    if (!sourcesChanged) {
      const validRows = previous.rows.filter(row => !row.loading && !row.error)
      if (validRows.length > 0) {
        nextCache.delete(owner.queryKey)
        nextCache.set(owner.queryKey, { rows: validRows, revision: previous.revision })
        if (nextCache.size > 8) {
          const oldestKey = nextCache.keys().next().value
          if (oldestKey !== undefined) nextCache.delete(oldestKey)
        }
      }
    }
    const cachedEntry = sourcesChanged ? undefined : nextCache.get(queryKey)
    const cached =
      cachedEntry && cachedEntry.revision === previous.revision ? cachedEntry : undefined
    const initial =
      owner.queryKey === queryKey
        ? previous
        : cached
          ? {
              rows: cached.rows.map(row => ({ ...row, loading: true, error: false })),
              revision: previous.revision,
            }
          : { rows: [], revision: previous.revision }
    setOwner({
      sources: [...sources],
      queryKey,
      cache: nextCache,
      source: createPersonalHomeIssuesSource(
        sources,
        { scope, includeCompleted, viewerIds: [...viewerIds], order },
        initial,
        subscribeChanges
      ),
    })
  }
  const creationKey = creation?.key
  const onCreationHandled = creation?.onHandled
  const subscribe = useCallback(
    (listener: () => void) =>
      owner.source.subscribe(
        listener,
        active,
        creationKey === undefined ? undefined : { key: creationKey, onHandled: onCreationHandled }
      ),
    [owner.source, active, creationKey, onCreationHandled]
  )
  const snapshot = useSyncExternalStore(
    active || creation ? subscribe : subscribeInactive,
    owner.source.getSnapshot,
    owner.source.getSnapshot
  )
  const current = snapshot.rows.map(row => ({ ...row, loading: active && row.loading }))
  const items = useMemo(() => snapshot.rows.flatMap(row => row.items), [snapshot.rows])
  const replaceIssue = useCallback(
    (updated: Parameters<typeof owner.source.replaceIssue>[0]) => {
      owner.source.replaceIssue(updated)
      for (const [key, entry] of owner.cache) {
        owner.cache.set(key, {
          ...entry,
          rows: entry.rows.map(row => ({
            ...row,
            items: row.items.map(item =>
              item.id === updated.id && item.cloud_project_id === updated.cloud_project_id
                ? { ...item, ...updated }
                : item
            ),
          })),
        })
      }
    },
    [owner]
  )
  return {
    sourceSnapshots: current,
    revision: snapshot.revision,
    items,
    loading: current.some(row => row.loading),
    error: current.some(row => row.error),
    hasMore: current.some(row => row.nextCursor !== null),
    canLoadMore: current.some(row => row.nextCursor !== null && !row.loading),
    reload: owner.source.reload,
    loadMore: owner.source.loadMore,
    replaceIssue,
  }
}

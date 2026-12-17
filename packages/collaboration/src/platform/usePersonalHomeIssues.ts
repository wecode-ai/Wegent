import { useCallback, useState, useSyncExternalStore } from 'react'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import {
  createPersonalHomeIssuesSource,
  PersonalHomePageList,
  type PersonalHomeIssueOrder,
  type PersonalHomeIssueSource,
  type PersonalHomeCreationNotice,
  type SubscribePersonalIssueChanges,
  type SelectPendingIssue,
} from './personalHomeIssuesSource'
export type { PersonalHomeIssueOrder } from './personalHomeIssuesSource'
const subscribeInactive = () => () => undefined
const MAX_CACHED_QUERIES = 8
const MAX_CACHED_ITEMS_PER_SOURCE = 30
const MAX_CACHED_TOTAL_ROWS = 240

function snapshotRowCount<Source extends PersonalHomeIssueSource>(
  snapshot: NonNullable<Parameters<typeof createPersonalHomeIssuesSource<Source>>[2]>
): number {
  let count = 0
  for (const row of snapshot.rows) count += row.itemCount
  return count
}

function capRowPages(
  pages: Iterable<readonly WorkspaceMyWorkItem[]>,
  limit: number
): { pages: PersonalHomePageList; itemCount: number } {
  const capped: WorkspaceMyWorkItem[] = []
  for (const page of pages) {
    for (const item of page) {
      capped.push(item)
      if (capped.length >= limit) {
        return { pages: new PersonalHomePageList([capped]), itemCount: capped.length }
      }
    }
  }
  return {
    pages: new PersonalHomePageList(capped.length > 0 ? [capped] : []),
    itemCount: capped.length,
  }
}

function sameIssueObservation(left: WorkspaceMyWorkItem, right: WorkspaceMyWorkItem): boolean {
  if (
    left.version !== right.version ||
    left.updated_at !== right.updated_at ||
    left.content_revision !== right.content_revision ||
    left.status !== right.status ||
    left.activity_read_sequence !== right.activity_read_sequence ||
    left.is_unread !== right.is_unread
  )
    return false
  const requests = left.human_requests ?? []
  const observed = right.human_requests ?? []
  if (requests.length !== observed.length) return false
  const byId = new Map(observed.map(request => [request.id, request]))
  return requests.every(request => {
    const current = byId.get(request.id)
    return (
      current &&
      request.version === current.version &&
      request.status === current.status &&
      request.updated_at === current.updated_at &&
      request.recipient_user_id === current.recipient_user_id &&
      request.responsible_user_id === current.responsible_user_id
    )
  })
}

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
  subscribeChanges?: SubscribePersonalIssueChanges,
  selectPendingIssue?: SelectPendingIssue
) {
  type SourceSnapshot = NonNullable<Parameters<typeof createPersonalHomeIssuesSource<Source>>[2]>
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
      // A newer observation in another query can invalidate an older cached result,
      // even without a local mutation or a subscription-driven reload.
      for (const [key, entry] of nextCache) {
        const contradicted = entry.rows.some(row => {
          for (const page of row.pages) {
            for (const item of page) {
              const observed = owner.source.getItem(row.api, item)
              if (observed && !sameIssueObservation(item, observed)) return true
            }
          }
          return false
        })
        if (contradicted) nextCache.delete(key)
      }
      const validRows = previous.rows
        .filter(row => !row.loading && !row.error)
        .map(row => {
          if (row.itemCount <= MAX_CACHED_ITEMS_PER_SOURCE) return row
          const capped = capRowPages(row.pages, MAX_CACHED_ITEMS_PER_SOURCE)
          return {
            ...row,
            pages: capped.pages,
            itemCount: capped.itemCount,
            nextCursor: null,
          }
        })
      if (validRows.length > 0) {
        nextCache.delete(owner.queryKey)
        nextCache.set(owner.queryKey, {
          rows: validRows,
          revision: previous.revision,
        })
        let totalRows = 0
        for (const entry of nextCache.values()) totalRows += snapshotRowCount(entry)
        while (
          nextCache.size > MAX_CACHED_QUERIES ||
          (totalRows > MAX_CACHED_TOTAL_ROWS && nextCache.size > 1)
        ) {
          const oldestKey = nextCache.keys().next().value
          if (oldestKey === undefined) break
          const removed = nextCache.get(oldestKey)
          if (removed) totalRows -= snapshotRowCount(removed)
          nextCache.delete(oldestKey)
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
              rows: cached.rows.map(row => ({
                ...row,
                loading: true,
                loadingMore: false,
                error: false,
              })),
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
  const replaceIssue = useCallback(
    (updated: Parameters<typeof owner.source.replaceIssue>[0]) => {
      owner.source.replaceIssue(updated)
      for (const key of Array.from(owner.cache.keys())) {
        if (key !== owner.queryKey) owner.cache.delete(key)
      }
    },
    [owner]
  )
  return {
    sourceSnapshots: current,
    revision: snapshot.revision,
    pages: snapshot.pages,
    changeLog: snapshot.changeLog,
    pendingItems: owner.source.getPendingItems(selectPendingIssue),
    loading: current.some(row => row.loading),
    loadingMore: current.some(row => row.loading && row.loadingMore),
    error: current.some(row => row.error),
    hasMore: current.some(row => row.nextCursor !== null),
    canLoadMore: current.some(row => row.nextCursor !== null && !row.loading),
    canAutoLoadMore: current.some(row => row.nextCursor !== null && !row.loading && !row.error),
    reload: owner.source.reload,
    retry: owner.source.retry,
    loadMore: owner.source.loadMore,
    replaceIssue,
  }
}

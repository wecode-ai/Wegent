import type { SharedWorkspaceApi, WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'

export type PersonalHomeIssueSource = {
  myWork?: Pick<NonNullable<SharedWorkspaceApi['myWork']>, 'page'>
}

export type SubscribePersonalIssueChanges = (reload: () => void) => () => void

export interface PersonalHomeCreationNotice {
  key: string
  onHandled?(key: string): void
}

export type PersonalHomeIssueOrder = 'attention' | 'activity' | 'assignment' | 'priority'
interface Query {
  scope: 'assigned' | 'created' | 'participating'
  order: PersonalHomeIssueOrder
  includeCompleted: boolean
  viewerIds: (string | number)[]
}
interface Row<Source> {
  queryKey: string
  scopeKey: string
  api: Source
  items: WorkspaceMyWorkItem[]
  nextCursor: string | null
  loading: boolean
  error: boolean
}
interface Snapshot<Source> {
  rows: Row<Source>[]
  revision: number
}

/** Each authority owns a bounded page; one source failing never blocks another. */
export function createPersonalHomeIssuesSource<Source extends PersonalHomeIssueSource>(
  sourceApis: Source[],
  query: Query,
  initial?: Snapshot<Source>,
  subscribeChanges?: SubscribePersonalIssueChanges
) {
  const apis = [...sourceApis]
  const scopeKey = JSON.stringify([
    query.scope,
    query.includeCompleted,
    JSON.stringify(query.viewerIds),
    query.order,
  ])
  const queryKey = (revision: number) => JSON.stringify([revision, scopeKey])
  let detach: (() => void) | undefined
  let snapshot: Snapshot<Source> = {
    rows: apis.map(
      api =>
        initial?.rows.find(row => row.api === api && row.scopeKey === scopeKey) ?? {
          scopeKey,
          queryKey: queryKey(initial?.revision ?? 0),
          api,
          items: [],
          nextCursor: null,
          loading: true,
          error: false,
        }
    ),
    revision: initial?.revision ?? 0,
  }
  let generation = 0
  const pendingPages = new Set<Source>()
  const rowItemIndices = new Map<Source, Map<string, number>>()
  const listeners = new Map<() => void, boolean>()
  const setRowIndex = (api: Source, items: readonly WorkspaceMyWorkItem[]) => {
    const indexMap = new Map<string, number>()
    for (let index = 0; index < items.length; index += 1) {
      indexMap.set(items[index].id, index)
    }
    rowItemIndices.set(api, indexMap)
  }
  const appendRowItems = (
    api: Source,
    existing: readonly WorkspaceMyWorkItem[],
    incoming: readonly WorkspaceMyWorkItem[]
  ): WorkspaceMyWorkItem[] => {
    let indexMap = rowItemIndices.get(api)
    if (!indexMap) {
      setRowIndex(api, existing)
      indexMap = rowItemIndices.get(api)!
    }
    const next = existing.slice()
    for (const item of incoming) {
      const existingIndex = indexMap.get(item.id)
      if (existingIndex !== undefined) {
        next[existingIndex] = item
      } else {
        indexMap.set(item.id, next.length)
        next.push(item)
      }
    }
    return next
  }
  const consumedCreations = new Set<string>()
  const hasActiveReaders = () => [...listeners.values()].some(active => active)
  const publish = () => {
    for (const listener of listeners.keys()) listener()
  }
  const update = (api: Source, change: (row: Row<Source>) => Row<Source>) => {
    snapshot = {
      ...snapshot,
      rows: snapshot.rows.map(row => (row.api === api ? change(row) : row)),
    }
    publish()
  }
  const current = (epoch: number) => hasActiveReaders() && generation === epoch
  const readFirstPages = async () => {
    if (!hasActiveReaders()) return
    const epoch = ++generation
    pendingPages.clear()
    rowItemIndices.clear()
    snapshot = {
      ...snapshot,
      rows: snapshot.rows.map(row => ({
        ...row,
        queryKey: queryKey(snapshot.revision),
        scopeKey,
        loading: true,
        error: false,
      })),
    }
    publish()
    await Promise.all(
      apis.map(async api => {
        try {
          await Promise.resolve()
          if (!current(epoch)) return
          if (!api.myWork?.page) throw new Error('Paged My work is unavailable')
          const page = await api.myWork.page({ ...query, limit: 30 })
          if (current(epoch)) {
            setRowIndex(api, page.items)
            update(api, row => ({
              ...row,
              items: page.items,
              nextCursor: page.nextCursor,
              loading: false,
              error: false,
            }))
          }
        } catch {
          if (current(epoch))
            update(api, row => ({ ...row, nextCursor: null, loading: false, error: true }))
        }
      })
    )
  }
  const reload = () => {
    snapshot = { ...snapshot, revision: snapshot.revision + 1 }
    void readFirstPages()
  }
  const loadMore = async (options?: { retryFailed?: boolean; onlyFailed?: boolean }) => {
    if (!hasActiveReaders()) return
    const retryFailed = options?.retryFailed ?? true
    const onlyFailed = options?.onlyFailed ?? false
    const epoch = generation
    await Promise.all(
      snapshot.rows
        .filter(
          row =>
            row.nextCursor &&
            !row.loading &&
            (onlyFailed ? row.error : retryFailed || !row.error) &&
            !pendingPages.has(row.api)
        )
        .map(async row => {
          const api = row.api
          pendingPages.add(api)
          update(api, current => ({ ...current, loading: true, error: false }))
          try {
            if (!api.myWork?.page) throw new Error('Paged My work is unavailable')
            const page = await api.myWork.page({ ...query, cursor: row.nextCursor!, limit: 30 })
            if (current(epoch))
              update(api, current => ({
                ...current,
                items: appendRowItems(api, current.items, page.items),
                nextCursor: page.nextCursor,
                loading: false,
                error: false,
              }))
          } catch {
            if (current(epoch))
              update(api, current => ({ ...current, loading: false, error: true }))
          } finally {
            if (current(epoch)) pendingPages.delete(api)
          }
        })
    )
  }
  const retry = async () => {
    if (!hasActiveReaders()) return
    const failedFirstPage = snapshot.rows.filter(
      row => row.error && !row.nextCursor && !row.loading && !pendingPages.has(row.api)
    )
    const failedNextPage = snapshot.rows.some(
      row => row.error && row.nextCursor && !row.loading && !pendingPages.has(row.api)
    )
    if (!failedFirstPage.length && !failedNextPage) {
      reload()
      return
    }
    const epoch = generation
    await Promise.all([
      ...failedFirstPage.map(async row => {
        const api = row.api
        pendingPages.add(api)
        update(api, current => ({ ...current, loading: true, error: false }))
        try {
          if (!api.myWork?.page) throw new Error('Paged My work is unavailable')
          const page = await api.myWork.page({ ...query, limit: 30 })
          if (current(epoch)) {
            setRowIndex(api, page.items)
            update(api, current => ({
              ...current,
              items: page.items,
              nextCursor: page.nextCursor,
              loading: false,
              error: false,
            }))
          }
        } catch {
          if (current(epoch))
            update(api, current => ({ ...current, nextCursor: null, loading: false, error: true }))
        } finally {
          if (current(epoch)) pendingPages.delete(api)
        }
      }),
      ...(failedNextPage ? [loadMore({ retryFailed: true, onlyFailed: true })] : []),
    ])
  }
  return {
    getSnapshot: () => snapshot,
    reload,
    retry,
    loadMore,
    replaceIssue(updated: WorkspaceMyWorkItem) {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        rows: snapshot.rows.map(row => ({
          ...row,
          items: row.items.map(item =>
            item.id === updated.id && item.cloud_project_id === updated.cloud_project_id
              ? { ...item, ...updated }
              : item
          ),
        })),
      }
      publish()
    },
    subscribe(listener: () => void, active = true, creation?: PersonalHomeCreationNotice) {
      const wasActive = hasActiveReaders()
      listeners.set(listener, active)
      const created = creation && !consumedCreations.has(creation.key)
      if (created) {
        consumedCreations.add(creation.key)
        snapshot = { ...snapshot, revision: snapshot.revision + 1 }
      }
      if (active && !wasActive) {
        const stopChanges = subscribeChanges?.(reload)
        window.addEventListener('focus', reload)
        detach = () => {
          stopChanges?.()
          window.removeEventListener('focus', reload)
        }
        void readFirstPages()
      } else if (created && hasActiveReaders()) {
        void readFirstPages()
      }
      if (created && listeners.has(listener)) creation.onHandled?.(creation.key)
      return () => {
        listeners.delete(listener)
        if (!hasActiveReaders()) {
          generation += 1
          pendingPages.clear()
          rowItemIndices.clear()
          detach?.()
          detach = undefined
        }
      }
    },
  }
}

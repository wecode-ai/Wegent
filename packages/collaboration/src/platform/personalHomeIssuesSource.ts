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
  pages: readonly (readonly WorkspaceMyWorkItem[])[]
  itemCount: number
  nextCursor: string | null
  loading: boolean
  error: boolean
}
interface Snapshot<Source> {
  rows: Row<Source>[]
  pages: readonly (readonly WorkspaceMyWorkItem[])[]
  revision: number
}
interface PageItemLocation {
  pageIndex: number
  itemIndex: number
}

function collectSnapshotPages<Source>(
  rows: readonly Row<Source>[]
): readonly (readonly WorkspaceMyWorkItem[])[] {
  const pages: Array<readonly WorkspaceMyWorkItem[]> = []
  for (const row of rows) {
    for (const page of row.pages) {
      if (page.length > 0) pages.push(page)
    }
  }
  return pages
}

export function flattenPersonalHomeRowItems<Source>(
  row: Pick<Row<Source>, 'pages'>
): WorkspaceMyWorkItem[] {
  const result: WorkspaceMyWorkItem[] = []
  for (const page of row.pages) {
    for (const item of page) result.push(item)
  }
  return result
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
  const initialRows: Row<Source>[] = apis.map(
    api =>
      initial?.rows.find(row => row.api === api && row.scopeKey === scopeKey) ?? {
        scopeKey,
        queryKey: queryKey(initial?.revision ?? 0),
        api,
        pages: [],
        itemCount: 0,
        nextCursor: null,
        loading: true,
        error: false,
      }
  )
  let snapshot: Snapshot<Source> = {
    rows: initialRows,
    pages: collectSnapshotPages(initialRows),
    revision: initial?.revision ?? 0,
  }
  let generation = 0
  const pendingPages = new Set<Source>()
  const rowItemIndices = new Map<Source, Map<string, PageItemLocation>>()
  const listeners = new Map<() => void, boolean>()

  const buildRowIndex = (
    api: Source,
    pages: readonly (readonly WorkspaceMyWorkItem[])[]
  ): Map<string, PageItemLocation> => {
    const indexMap = new Map<string, PageItemLocation>()
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const page = pages[pageIndex]
      for (let itemIndex = 0; itemIndex < page.length; itemIndex += 1) {
        indexMap.set(page[itemIndex].id, { pageIndex, itemIndex })
      }
    }
    rowItemIndices.set(api, indexMap)
    return indexMap
  }

  const ensureRowIndex = (
    api: Source,
    pages: readonly (readonly WorkspaceMyWorkItem[])[]
  ): Map<string, PageItemLocation> => rowItemIndices.get(api) ?? buildRowIndex(api, pages)

  const setFirstPage = (
    api: Source,
    incoming: readonly WorkspaceMyWorkItem[]
  ): { pages: readonly (readonly WorkspaceMyWorkItem[])[]; itemCount: number } => {
    const pages = incoming.length > 0 ? [incoming] : []
    buildRowIndex(api, pages)
    return { pages, itemCount: incoming.length }
  }

  const appendRowPage = (
    api: Source,
    existingPages: readonly (readonly WorkspaceMyWorkItem[])[],
    existingCount: number,
    incoming: readonly WorkspaceMyWorkItem[]
  ): {
    pages: readonly (readonly WorkspaceMyWorkItem[])[]
    itemCount: number
    changed: boolean
  } => {
    if (incoming.length === 0) {
      return { pages: existingPages, itemCount: existingCount, changed: false }
    }
    const indexMap = ensureRowIndex(api, existingPages)
    let updatedPages: Map<number, WorkspaceMyWorkItem[]> | null = null
    const appendedPage: WorkspaceMyWorkItem[] = []
    const appendedIndices = new Map<string, number>()
    for (const item of incoming) {
      const existingLoc = indexMap.get(item.id)
      if (existingLoc !== undefined) {
        if (!updatedPages) updatedPages = new Map()
        let pageCopy = updatedPages.get(existingLoc.pageIndex)
        if (!pageCopy) {
          pageCopy = existingPages[existingLoc.pageIndex].slice()
          updatedPages.set(existingLoc.pageIndex, pageCopy)
        }
        pageCopy[existingLoc.itemIndex] = item
      } else {
        const duplicateInPage = appendedIndices.get(item.id)
        if (duplicateInPage !== undefined) {
          appendedPage[duplicateInPage] = item
        } else {
          appendedIndices.set(item.id, appendedPage.length)
          appendedPage.push(item)
        }
      }
    }
    for (const [id, itemIndex] of appendedIndices) {
      indexMap.set(id, {
        pageIndex: existingPages.length,
        itemIndex,
      })
    }
    const nextPages: Array<readonly WorkspaceMyWorkItem[]> = existingPages.map(
      (page, pageIndex) => updatedPages?.get(pageIndex) ?? page
    )
    if (appendedPage.length > 0) {
      nextPages.push(appendedPage)
    }
    return {
      pages: nextPages,
      itemCount: existingCount + appendedPage.length,
      changed: true,
    }
  }

  const consumedCreations = new Set<string>()
  const hasActiveReaders = () => [...listeners.values()].some(active => active)
  const publish = () => {
    for (const listener of listeners.keys()) listener()
  }
  const update = (
    api: Source,
    change: (row: Row<Source>) => Row<Source>,
    options?: { pagesChanged?: boolean }
  ) => {
    const nextRows = snapshot.rows.map(row => (row.api === api ? change(row) : row))
    snapshot = {
      ...snapshot,
      rows: nextRows,
      pages: options?.pagesChanged ? collectSnapshotPages(nextRows) : snapshot.pages,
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
            const first = setFirstPage(api, page.items)
            update(
              api,
              row => ({
                ...row,
                pages: first.pages,
                itemCount: first.itemCount,
                nextCursor: page.nextCursor,
                loading: false,
                error: false,
              }),
              { pagesChanged: true }
            )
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
          update(api, currentRow => ({ ...currentRow, loading: true, error: false }))
          try {
            if (!api.myWork?.page) throw new Error('Paged My work is unavailable')
            const page = await api.myWork.page({ ...query, cursor: row.nextCursor!, limit: 30 })
            if (current(epoch)) {
              update(
                api,
                currentRow => {
                  const merged = appendRowPage(
                    api,
                    currentRow.pages,
                    currentRow.itemCount,
                    page.items
                  )
                  return {
                    ...currentRow,
                    pages: merged.pages,
                    itemCount: merged.itemCount,
                    nextCursor: page.nextCursor,
                    loading: false,
                    error: false,
                  }
                },
                { pagesChanged: page.items.length > 0 }
              )
            }
          } catch {
            if (current(epoch))
              update(api, currentRow => ({ ...currentRow, loading: false, error: true }))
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
        update(api, currentRow => ({ ...currentRow, loading: true, error: false }))
        try {
          if (!api.myWork?.page) throw new Error('Paged My work is unavailable')
          const page = await api.myWork.page({ ...query, limit: 30 })
          if (current(epoch)) {
            const first = setFirstPage(api, page.items)
            update(
              api,
              currentRow => ({
                ...currentRow,
                pages: first.pages,
                itemCount: first.itemCount,
                nextCursor: page.nextCursor,
                loading: false,
                error: false,
              }),
              { pagesChanged: true }
            )
          }
        } catch {
          if (current(epoch))
            update(api, currentRow => ({
              ...currentRow,
              nextCursor: null,
              loading: false,
              error: true,
            }))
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
      let anyRowChanged = false
      const nextRows = snapshot.rows.map(row => {
        const indexMap = ensureRowIndex(row.api, row.pages)
        const loc = indexMap.get(updated.id)
        if (!loc) return row
        const targetPage = row.pages[loc.pageIndex]
        const existingItem = targetPage?.[loc.itemIndex]
        if (!existingItem || existingItem.cloud_project_id !== updated.cloud_project_id) {
          return row
        }
        anyRowChanged = true
        const nextPage = targetPage.slice()
        nextPage[loc.itemIndex] = { ...existingItem, ...updated }
        const nextPages = row.pages.slice()
        nextPages[loc.pageIndex] = nextPage
        return {
          ...row,
          pages: nextPages,
        }
      })
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        rows: anyRowChanged ? nextRows : snapshot.rows,
        pages: anyRowChanged ? collectSnapshotPages(nextRows) : snapshot.pages,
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

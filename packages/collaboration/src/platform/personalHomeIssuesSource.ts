import type { SharedWorkspaceApi, WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import { pendingIssueHumanRequests } from '../issueParticipation'
import { OrderedItemList } from './orderedItemList'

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
  pages: PersonalHomePageList
  itemCount: number
  nextCursor: string | null
  loading: boolean
  loadingMore: boolean
  error: boolean
  cause?: unknown
}
interface Snapshot<Source> {
  rows: Row<Source>[]
  revision: number
}
export type PersonalHomeIssuesChangeNode =
  | { kind: 'reset' }
  | {
      kind: 'upsert'
      items: readonly WorkspaceMyWorkItem[]
      prev: PersonalHomeIssuesChangeNode
    }

export interface PersonalHomePendingItemList extends Iterable<WorkspaceMyWorkItem> {
  readonly length: number
}

export type SelectPendingIssue = (item: WorkspaceMyWorkItem) => WorkspaceMyWorkItem | null

interface LiveSnapshot<Source> extends Snapshot<Source> {
  pages: Iterable<readonly WorkspaceMyWorkItem[]>
  changeLog: PersonalHomeIssuesChangeNode
  pendingItems: PersonalHomePendingItemList
}

type IssuePage = readonly WorkspaceMyWorkItem[]
type IndexedPage = { index: number; items: IssuePage }
type ProjectPages = { key: string; pages: OrderedItemList<IndexedPage> }

const comparePageIndex = (left: IndexedPage, right: IndexedPage) => left.index - right.index
const emptyProjectPages = new OrderedItemList(comparePageIndex)
const compareProjectKey = (left: ProjectPages, right: ProjectPages) =>
  left.key < right.key ? -1 : left.key > right.key ? 1 : 0

function partitionPage(items: IssuePage): Map<string, WorkspaceMyWorkItem[]> {
  const projects = new Map<string, WorkspaceMyWorkItem[]>()
  for (const item of items) {
    if (!item.cloud_project_id) continue
    const key = item.cloud_project_id
    const project = projects.get(key)
    if (project) project.push(item)
    else projects.set(key, [item])
  }
  return projects
}

function replaceProjectPage(
  projects: OrderedItemList<ProjectPages>,
  index: number,
  before: IssuePage,
  after: IssuePage
) {
  const previous = partitionPage(before)
  const next = partitionPage(after)
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    const probe = { key, pages: emptyProjectPages }
    const existing = projects.getAt(projects.indexOf(probe))
    const pages = existing?.pages.snapshot() ?? new OrderedItemList(comparePageIndex)
    const items = next.get(key)
    if (items) pages.insert({ index, items })
    else pages.remove({ index, items: [] })
    if (pages.size) projects.insert({ key, pages })
    else if (existing) projects.remove(existing)
  }
}

/** Page references are path-copied only where an append or replacement changes them. */
export class PersonalHomePageList implements Iterable<IssuePage> {
  private pages: OrderedItemList<IndexedPage>
  private projects?: OrderedItemList<ProjectPages>

  constructor(pages: readonly IssuePage[] = []) {
    this.pages = new OrderedItemList(comparePageIndex)
    pages.forEach((items, index) => this.pages.insert({ index, items }))
  }

  get length() {
    return this.pages.size
  }

  getAt(index: number): IssuePage | undefined {
    return this.pages.getAt(index)?.items
  }

  *projectItems(key: string): IterableIterator<WorkspaceMyWorkItem> {
    if (!this.projects) {
      this.projects = new OrderedItemList(compareProjectKey)
      for (const page of this.pages) {
        replaceProjectPage(this.projects, page.index, [], page.items)
      }
    }
    const projects = this.projects
    const project = projects.getAt(projects.indexOf({ key, pages: emptyProjectPages }))
    if (project) for (const page of project.pages) yield* page.items
  }

  withChanges(
    replacements: ReadonlyMap<number, IssuePage>,
    appended?: IssuePage
  ): PersonalHomePageList {
    const next = new PersonalHomePageList()
    next.pages = this.pages.snapshot()
    next.projects = this.projects?.snapshot()
    for (const [index, items] of replacements) {
      next.pages.insert({ index, items })
      if (next.projects) replaceProjectPage(next.projects, index, this.getAt(index) ?? [], items)
    }
    if (appended?.length) {
      next.pages.insert({ index: this.length, items: appended })
      if (next.projects) replaceProjectPage(next.projects, this.length, [], appended)
    }
    return next
  }

  *[Symbol.iterator](): IterableIterator<IssuePage> {
    for (const page of this.pages) yield page.items
  }
}
interface PageItemLocation {
  pageIndex: number
  itemIndex: number
}

function issueKey(item: Pick<WorkspaceMyWorkItem, 'id' | 'cloud_project_id'>): string {
  return JSON.stringify([item.cloud_project_id, item.id])
}

function collectSnapshotPages<Source>(rows: readonly Row<Source>[]): Iterable<IssuePage> {
  return {
    *[Symbol.iterator]() {
      for (const row of rows) yield* row.pages
    },
  }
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
        pages: new PersonalHomePageList(),
        itemCount: 0,
        nextCursor: null,
        loading: true,
        loadingMore: false,
        error: false,
      }
  )
  type PendingEntry = { ordinal: number; item: WorkspaceMyWorkItem }
  const pendingBySource = new Map<
    Source,
    {
      ordered: OrderedItemList<PendingEntry>
      entries: Map<string, PendingEntry>
      nextOrdinal: number
    }
  >()
  const newPendingTree = () =>
    new OrderedItemList<PendingEntry>((left, right) => left.ordinal - right.ordinal)
  const collectPending = (
    getTree = (api: Source) => pendingBySource.get(api)?.ordered
  ): PersonalHomePendingItemList => {
    const sources = apis.map(api => getTree(api)?.snapshot())
    return {
      length: sources.reduce((count, source) => count + (source?.size ?? 0), 0),
      *[Symbol.iterator]() {
        for (const source of sources) {
          if (source) for (const entry of source) yield entry.item
        }
      },
    }
  }
  let selection:
    | {
        select: SelectPendingIssue
        bySource: Map<Source, OrderedItemList<PendingEntry>>
        snapshot: PersonalHomePendingItemList
      }
    | undefined
  const updatePending = (api: Source, items: readonly WorkspaceMyWorkItem[], reset = false) => {
    const previous = pendingBySource.get(api)
    const pending =
      reset || !previous
        ? { ordered: newPendingTree(), entries: new Map<string, PendingEntry>(), nextOrdinal: 0 }
        : previous
    const selected = selection && (selection.bySource.get(api) ?? newPendingTree())
    let selectedChanged = false
    if (reset && selected?.size) {
      selected.clear()
      selectedChanged = true
    }
    let changed = reset && Boolean(previous?.entries.size)
    for (const item of items) {
      const key = issueKey(item)
      const existing = pending.entries.get(key)
      if (pendingIssueHumanRequests(item).length) {
        if (existing?.item === item) continue
        const entry = { ordinal: existing?.ordinal ?? pending.nextOrdinal++, item }
        pending.entries.set(key, entry)
        pending.ordered.insert(entry)
        changed = true
        if (selection && selected) {
          const match = selection.select(item)
          if (match) {
            selected.insert({ ...entry, item: match })
            selectedChanged = true
          } else if (existing && selected.remove(existing)) selectedChanged = true
        }
      } else if (existing) {
        pending.entries.delete(key)
        pending.ordered.remove(existing)
        changed = true
        if (selected?.remove(existing)) selectedChanged = true
      }
    }
    pendingBySource.set(api, pending)
    if (selection && selected) {
      selection.bySource.set(api, selected)
      if (selectedChanged)
        selection.snapshot = collectPending(source => selection?.bySource.get(source))
    }
    return changed
  }
  for (const row of initialRows) {
    for (const page of row.pages) updatePending(row.api, page)
  }
  let snapshot: LiveSnapshot<Source> = {
    rows: initialRows,
    pages: collectSnapshotPages(initialRows),
    revision: initial?.revision ?? 0,
    changeLog: { kind: 'reset' },
    pendingItems: collectPending(),
  }
  let generation = 0
  // Retain enough deltas for concurrent readers without keeping superseded Issues indefinitely.
  const changeHistory: Array<Extract<PersonalHomeIssuesChangeNode, { kind: 'upsert' }>> = []
  const publishChange = (
    items: readonly WorkspaceMyWorkItem[],
    reset = false
  ): PersonalHomeIssuesChangeNode => {
    if (reset) {
      changeHistory.length = 0
      return { kind: 'reset' }
    }
    const node = { kind: 'upsert' as const, items, prev: snapshot.changeLog }
    changeHistory.push(node)
    if (changeHistory.length > 128) {
      changeHistory.shift()
      changeHistory[0].prev = { kind: 'reset' }
    }
    return node
  }
  const pendingPages = new Set<Source>()
  const rowItemIndices = new Map<Source, Map<string, PageItemLocation>>()
  const listeners = new Map<() => void, boolean>()

  const buildRowIndex = (
    api: Source,
    pages: PersonalHomePageList
  ): Map<string, PageItemLocation> => {
    const indexMap = new Map<string, PageItemLocation>()
    let pageIndex = 0
    for (const page of pages) {
      for (let itemIndex = 0; itemIndex < page.length; itemIndex += 1) {
        indexMap.set(issueKey(page[itemIndex]), { pageIndex, itemIndex })
      }
      pageIndex += 1
    }
    rowItemIndices.set(api, indexMap)
    return indexMap
  }

  const ensureRowIndex = (
    api: Source,
    pages: PersonalHomePageList
  ): Map<string, PageItemLocation> => rowItemIndices.get(api) ?? buildRowIndex(api, pages)

  const setFirstPage = (
    api: Source,
    incoming: readonly WorkspaceMyWorkItem[]
  ): { pages: PersonalHomePageList; itemCount: number } => {
    const pages = new PersonalHomePageList(incoming.length > 0 ? [incoming] : [])
    buildRowIndex(api, pages)
    return { pages, itemCount: incoming.length }
  }

  const appendRowPage = (
    api: Source,
    existingPages: PersonalHomePageList,
    existingCount: number,
    incoming: readonly WorkspaceMyWorkItem[]
  ): {
    pages: PersonalHomePageList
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
      const key = issueKey(item)
      const existingLoc = indexMap.get(key)
      if (existingLoc !== undefined) {
        if (!updatedPages) updatedPages = new Map()
        let pageCopy = updatedPages.get(existingLoc.pageIndex)
        if (!pageCopy) {
          pageCopy = existingPages.getAt(existingLoc.pageIndex)!.slice()
          updatedPages.set(existingLoc.pageIndex, pageCopy)
        }
        pageCopy[existingLoc.itemIndex] = item
      } else {
        const duplicateInPage = appendedIndices.get(key)
        if (duplicateInPage !== undefined) {
          appendedPage[duplicateInPage] = item
        } else {
          appendedIndices.set(key, appendedPage.length)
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
    const nextPages = existingPages.withChanges(updatedPages ?? new Map(), appendedPage)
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
    options?: { items: readonly WorkspaceMyWorkItem[]; reset?: boolean }
  ) => {
    const nextRows = snapshot.rows.map(row => (row.api === api ? change(row) : row))
    const pagesChanged = options && (options.reset || options.items.length > 0)
    const pendingChanged = pagesChanged && updatePending(api, options.items, options.reset)
    snapshot = {
      ...snapshot,
      rows: nextRows,
      pages: pagesChanged ? collectSnapshotPages(nextRows) : snapshot.pages,
      changeLog: pagesChanged ? publishChange(options.items, options.reset) : snapshot.changeLog,
      pendingItems: pendingChanged ? collectPending() : snapshot.pendingItems,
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
        loadingMore: false,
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
              { items: page.items, reset: true }
            )
          }
        } catch (cause) {
          if (current(epoch))
            update(api, row => ({ ...row, nextCursor: null, loading: false, error: true, cause }))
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
          update(api, currentRow => ({
            ...currentRow,
            loading: true,
            loadingMore: true,
            error: false,
          }))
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
                    loadingMore: false,
                    error: false,
                  }
                },
                { items: page.items }
              )
            }
          } catch (cause) {
            if (current(epoch))
              update(api, currentRow => ({
                ...currentRow,
                loading: false,
                loadingMore: false,
                error: true,
                cause,
              }))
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
              { items: page.items, reset: true }
            )
          }
        } catch (cause) {
          if (current(epoch))
            update(api, currentRow => ({
              ...currentRow,
              nextCursor: null,
              loading: false,
              error: true,
              cause,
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
    getPendingItems(select?: SelectPendingIssue): PersonalHomePendingItemList {
      if (!select) {
        selection = undefined
        return snapshot.pendingItems
      }
      if (selection?.select === select) return selection.snapshot
      const bySource = new Map<Source, OrderedItemList<PendingEntry>>()
      for (const [api, pending] of pendingBySource) {
        const selected = newPendingTree()
        for (const entry of pending.ordered) {
          const item = select(entry.item)
          if (item) selected.insert({ ...entry, item })
        }
        bySource.set(api, selected)
      }
      selection = { select, bySource, snapshot: collectPending(api => bySource.get(api)) }
      return selection.snapshot
    },
    getItem(api: Source, item: Pick<WorkspaceMyWorkItem, 'id' | 'cloud_project_id'>) {
      const row = snapshot.rows.find(candidate => candidate.api === api)
      if (!row || (row.loading && !row.loadingMore) || (row.error && !row.nextCursor))
        return undefined
      const location = ensureRowIndex(api, row.pages).get(issueKey(item))
      return location && row.pages.getAt(location.pageIndex)?.[location.itemIndex]
    },
    reload,
    retry,
    loadMore,
    replaceIssue(
      updated: Pick<WorkspaceMyWorkItem, 'id' | 'cloud_project_id'> & Partial<WorkspaceMyWorkItem>
    ) {
      const changedItems: WorkspaceMyWorkItem[] = []
      let pendingChanged = false
      const nextRows = snapshot.rows.map(row => {
        const indexMap = ensureRowIndex(row.api, row.pages)
        const loc = indexMap.get(issueKey(updated))
        if (!loc) return row
        const targetPage = row.pages.getAt(loc.pageIndex)
        const existingItem = targetPage?.[loc.itemIndex]
        if (!existingItem || existingItem.cloud_project_id !== updated.cloud_project_id) {
          return row
        }
        const nextPage = targetPage!.slice()
        const nextItem = { ...existingItem, ...updated }
        nextPage[loc.itemIndex] = nextItem
        changedItems.push(nextItem)
        pendingChanged = updatePending(row.api, [nextItem]) || pendingChanged
        const nextPages = row.pages.withChanges(new Map([[loc.pageIndex, nextPage]]))
        return {
          ...row,
          pages: nextPages,
        }
      })
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        rows: changedItems.length ? nextRows : snapshot.rows,
        pages: changedItems.length ? collectSnapshotPages(nextRows) : snapshot.pages,
        changeLog: changedItems.length ? publishChange(changedItems) : snapshot.changeLog,
        pendingItems: pendingChanged ? collectPending() : snapshot.pendingItems,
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
        const focusTarget = typeof document !== 'undefined' ? document.defaultView : undefined
        focusTarget?.addEventListener('focus', reload)
        detach = () => {
          stopChanges?.()
          focusTarget?.removeEventListener('focus', reload)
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

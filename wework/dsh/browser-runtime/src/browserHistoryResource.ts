import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { BrowserDataRange, BrowserHistoryActor } from '@/features/browser-tabs/browserProfile'
import { navigateTo } from '@/lib/navigation'
import {
  requestEmbeddedBrowserOpen,
  clearEmbeddedBrowserData,
  type EmbeddedBrowserDataKind,
} from '@/lib/embedded-browser'
import {
  embeddedBrowserHistoryNextCursor,
  removeEmbeddedBrowserHistoryEntries,
  searchEmbeddedBrowserHistory,
  type EmbeddedBrowserHistoryCursor,
  type EmbeddedBrowserHistoryEntry,
} from '@/lib/embedded-browser-history'

const OPEN_REQUEST_RETRY_DELAY_MS = 100
const OPEN_REQUEST_RETRY_LIMIT = 50

export function openEntryInBrowser(url: string) {
  navigateTo('/')
  let attempts = 0
  const tryOpen = () => {
    attempts += 1
    if (requestEmbeddedBrowserOpen(url)) return
    if (attempts < OPEN_REQUEST_RETRY_LIMIT) {
      window.setTimeout(tryOpen, OPEN_REQUEST_RETRY_DELAY_MS)
    }
  }
  window.setTimeout(tryOpen, OPEN_REQUEST_RETRY_DELAY_MS)
}

interface HistoryState {
  actor: BrowserHistoryActor | 'all'
  searchInput: string
  query: string
  entries: EmbeddedBrowserHistoryEntry[]
  cursor: EmbeddedBrowserHistoryCursor | null
  firstPageVersion: number
  loading: boolean
  loadingMore: boolean
  loadError: boolean
  paginationError: boolean
  removing: boolean
  clearing: boolean
  actionFailed: boolean
}

/** One active history page owns search debounce, reads, pagination and accepted mutations. */
export function createBrowserHistoryResource() {
  const listeners = new Set<() => void>()
  let state: HistoryState = {
    actor: 'all',
    searchInput: '',
    query: '',
    entries: [],
    cursor: null,
    firstPageVersion: 0,
    loading: true,
    loadingMore: false,
    loadError: false,
    paginationError: false,
    removing: false,
    clearing: false,
    actionFailed: false,
  }
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopRead: (() => void) | undefined
  const publish = (patch: Partial<HistoryState>) => {
    state = { ...state, ...patch }
    listeners.forEach(listener => listener())
  }
  const createQuery = (text: string, actor = state.actor) =>
    createAsyncResource(
      `browser-history/${actor}/${text}`,
      async signal => {
        // Allow a detached subscription to cancel before dispatching native I/O.
        await Promise.resolve()
        signal.throwIfAborted()
        return actor === 'all'
          ? searchEmbeddedBrowserHistory(text)
          : searchEmbeddedBrowserHistory(text, { actor })
      },
      {
        failure(error) {
          console.error('[Wework] Failed to load browsing history', error)
        },
      }
    )
  let query = createQuery('')
  const publishQuery = () => {
    const snapshot = query.getSnapshot()
    if (snapshot.status === 'loading') {
      generation += 1
      publish({ loading: true, loadingMore: false, paginationError: false, loadError: false })
    } else if (snapshot.status === 'ready' && snapshot.data) {
      publish({
        entries: snapshot.data,
        cursor: embeddedBrowserHistoryNextCursor(snapshot.data, snapshot.data.length),
        firstPageVersion: state.firstPageVersion + 1,
        loading: false,
        loadError: false,
      })
    } else if (snapshot.status === 'error') publish({ loading: false, loadError: true })
  }
  const commitSearch = (force = false) => {
    clearTimeout(timer)
    timer = undefined
    if ((!force && state.searchInput === state.query) || !listeners.size) return
    stopRead?.()
    generation += 1
    query = createQuery(state.searchInput)
    publish({
      query: state.searchInput,
      entries: [],
      cursor: null,
      loading: true,
      loadError: false,
      loadingMore: false,
      paginationError: false,
    })
    stopRead = query.subscribe(publishQuery)
  }
  const scheduleSearch = () => {
    clearTimeout(timer)
    timer = undefined
    if (listeners.size && state.searchInput !== state.query)
      timer = setTimeout(() => commitSearch(), 200)
  }
  const reload = () => {
    if (!listeners.size) return
    if (state.searchInput !== state.query) commitSearch()
    else void query.reload()
  }
  const mutate = async (
    kind: 'remove' | 'clear',
    ids: string[] = [],
    kinds?: EmbeddedBrowserDataKind[],
    range?: BrowserDataRange
  ) => {
    if (!listeners.size || state.removing || state.clearing || (kind === 'remove' && !ids.length))
      return false
    publish({ removing: kind === 'remove', clearing: kind === 'clear', actionFailed: false })
    try {
      if (kind === 'remove') await removeEmbeddedBrowserHistoryEntries(ids)
      else if (kinds) await clearEmbeddedBrowserData(kinds, range)
      else await clearEmbeddedBrowserData()
      if (!listeners.size) return false
      const removed = new Set(ids)
      publish({
        entries:
          kind === 'clear'
            ? kinds && (!kinds.includes('history') || range !== 'all')
              ? state.entries
              : []
            : state.entries.filter(entry => !removed.has(entry.id)),
        cursor: null,
      })
      reload()
      return true
    } catch (error) {
      console.error('[Wework] Failed to modify browsing history', error)
      if (listeners.size) publish({ actionFailed: true })
      return false
    } finally {
      publish({ removing: false, clearing: false })
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        stopRead = query.subscribe(publishQuery)
        scheduleSearch()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          clearTimeout(timer)
          timer = undefined
          generation += 1
          publish({ loadingMore: false })
          stopRead?.()
          stopRead = undefined
        }
      }
    },
    changeActor(actor: HistoryState['actor']) {
      if (actor === state.actor) return
      publish({ actor })
      commitSearch(true)
    },
    changeSearch(value: string) {
      if (!listeners.size) return
      publish({ searchInput: value })
      scheduleSearch()
    },
    reload,
    async loadNextPage() {
      if (!listeners.size || !state.cursor || state.loading || state.loadingMore || state.loadError)
        return
      const current = generation
      const text = state.query,
        cursor = state.cursor
      publish({ loadingMore: true, paginationError: false })
      try {
        const page = await searchEmbeddedBrowserHistory(
          text,
          state.actor === 'all' ? cursor : { ...cursor, actor: state.actor }
        )
        if (!listeners.size || current !== generation) return
        const entries = [...state.entries, ...page]
        publish({ entries, cursor: embeddedBrowserHistoryNextCursor(entries, page.length) })
      } catch (error) {
        if (listeners.size && current === generation) {
          console.error('[Wework] Failed to load more browsing history', error)
          publish({ paginationError: true })
        }
      } finally {
        if (listeners.size && current === generation) publish({ loadingMore: false })
      }
    },
    remove: (ids: string[]) => mutate('remove', [...new Set(ids)]),
    clear: (kinds?: EmbeddedBrowserDataKind[], range?: BrowserDataRange) =>
      mutate('clear', [], kinds, range),
    clearNotice() {
      if (listeners.size) publish({ actionFailed: false })
    },
  }
}

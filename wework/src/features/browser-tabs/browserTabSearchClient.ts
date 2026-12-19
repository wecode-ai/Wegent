import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type { RightWorkspacePanelProps } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'
import {
  BROWSER_MENTION_LIMIT,
  BROWSER_SWITCH_LIMIT,
  createBrowserMentionIndex,
  createBrowserSwitchTabIndex,
  createTabSearchSource,
  sameTabSignature,
  type BrowserMentionIndex,
  type BrowserSwitchTabIndex,
  type TabIndex,
  type TabSignature,
} from './browserMentions'
import type { TabSearchBatch, TabSearchResult } from './browserTabSearch.worker'

/** Keep display data local. Send only changed terms and at most one unacknowledged batch. */
function createTabSearchClient<K extends string, T, Index>(
  createIndex: (storage: TabIndex<K, T>) => Index,
  limit: number,
  createWorker: () => Worker
) {
  const items = new Map<K, { signature: TabSignature; item: T; terms: string[] }>()
  const waiters = new Set<() => void>()
  let subscribers = 0
  let worker: Worker | undefined
  let revision = 0
  let updates: TabSearchBatch['updates'] = []
  let inFlight: { id: number; source: symbol; query: string; ready: boolean } | undefined
  let result: { source: symbol; query: string; keys: string[] } | undefined
  let lastSearchVisitedNodes = 0
  let updateCount = 0
  const storage: TabIndex<K, T> = {
    get updateCount() {
      return updateCount
    },
    get lastSearchVisitedNodes() {
      return lastSearchVisitedNodes
    },
    upsert(key, signature, build) {
      const previous = items.get(key)
      if (sameTabSignature(previous?.signature, signature)) return false
      const { item, terms } = build()
      const changes = terms.map((term, i) => (term === previous?.terms[i] ? undefined : term))
      if (terms.length !== previous?.terms.length || changes.some(term => term !== undefined)) {
        updates.push([key, changes])
      }
      items.set(key, { signature, item, terms })
      updateCount++
      return true
    },
    remove(key) {
      if (!items.delete(key)) return false
      updates.push([key, null])
      updateCount++
      return true
    },
    search() {
      return result?.keys.map(key => items.get(key as K)!.item) ?? []
    },
  }
  let index = createIndex(storage)

  function resume() {
    if (inFlight) return
    const pending = [...waiters]
    waiters.clear()
    for (const listener of pending) listener()
  }

  function whenReady(listener: () => void) {
    waiters.add(listener)
    if (!inFlight) queueMicrotask(resume)
    return () => waiters.delete(listener)
  }

  function reset() {
    worker?.terminate()
    worker = undefined
    inFlight = undefined
    result = undefined
    updates = []
    items.clear()
    index = createIndex(storage)
  }

  function fail() {
    const failed = inFlight
    reset()
    console.error('[Browser] Tab search worker failed')
    if (failed) {
      result = { source: failed.source, query: failed.query, keys: [] }
    }
    queueMicrotask(resume)
  }

  function startWorker() {
    const current = createWorker()
    current.onerror = current.onmessageerror = () => {
      if (worker === current) fail()
    }
    current.onmessage = ({ data }: MessageEvent<TabSearchResult>) => {
      if (worker !== current || inFlight?.id !== data.id) return
      const { source, query, ready } = inFlight
      inFlight = undefined
      lastSearchVisitedNodes = data.visited
      if (ready) result = { source, query, keys: data.keys }
      resume()
    }
    return current
  }

  function bind<U>(
    sync: (index: Index, batchSize: number) => boolean,
    search: (index: Index, query: string) => U[],
    exclude?: string
  ) {
    const source = Symbol()
    const channel = createTabSearchSource(
      (batchSize, query) => {
        if (inFlight) return false
        if (result?.source === source && result.query === query) return true
        const ready = sync(index, batchSize)
        const id = ++revision
        result = undefined
        inFlight = { id, source, query, ready }
        try {
          worker ??= startWorker()
          worker.postMessage({
            id,
            updates,
            query: ready ? query : undefined,
            limit,
            exclude,
          } satisfies TabSearchBatch)
          updates = []
        } catch {
          fail()
        }
        return false
      },
      query => search(index, query),
      whenReady
    )
    return {
      ...channel,
      subscribe(listener: () => void) {
        subscribers++
        const stop = channel.subscribe(listener)
        return () => {
          stop()
          subscribers--
          // A new state snapshot replaces the subscription during the same React commit.
          if (!subscribers)
            queueMicrotask(() => {
              if (!subscribers) reset()
            })
        }
      },
    }
  }

  return { bind }
}

type BrowserStates = RightWorkspacePanelProps['browserStates']

export function createMentionSearchClient(createWorker: () => Worker) {
  const client = createTabSearchClient<
    string,
    ComposerExternalMentionCandidate,
    BrowserMentionIndex
  >(
    storage => createBrowserMentionIndex(BROWSER_MENTION_LIMIT, storage),
    BROWSER_MENTION_LIMIT,
    createWorker
  )
  return (states: BrowserStates, category: string) =>
    client.bind(
      (index, size) => index.sync(states, category, size),
      (index, query) => index.search(query)
    )
}

export function createSwitchSearchClient<T extends string>(
  isBrowserTab: (tab: T) => tab is T & keyof BrowserStates,
  createWorker: () => Worker
) {
  const client = createTabSearchClient<
    T,
    { id: T; title: string; url: string },
    BrowserSwitchTabIndex<T>
  >(
    storage => createBrowserSwitchTabIndex<T>(isBrowserTab, BROWSER_SWITCH_LIMIT, storage),
    BROWSER_SWITCH_LIMIT,
    createWorker
  )
  return (states: BrowserStates, activeView: string, select: (id: T) => void) =>
    client.bind(
      (index, size) => index.sync(states, size),
      (index, query) =>
        index.search(activeView, query).map(item => ({ ...item, select: () => select(item.id) })),
      activeView
    )
}

import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type {
  RightWorkspaceBrowserState,
  RightWorkspacePanelProps,
} from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

const FIELD_SEP = '\u0000'
const RECORD_SEP = '\u0001'
const BROWSER_MENTION_LIMIT = 50
const MAX_DELTA_HOPS = 32

type BrowserStatesMap = RightWorkspacePanelProps['browserStates']
type BrowserTabKey = keyof BrowserStatesMap

interface BrowserStateDeltaNode {
  prev: WeakRef<BrowserStatesMap>
  keys: readonly string[]
  prevNode?: BrowserStateDeltaNode
}

const browserStateDeltas = new WeakMap<BrowserStatesMap, BrowserStateDeltaNode>()

/** Record changed tab keys between consecutive immutable browserStates snapshots for O(Δ) index sync. */
export function recordBrowserStatesDelta<T extends BrowserStatesMap>(
  prev: BrowserStatesMap,
  next: T,
  keys: readonly string[]
): T {
  if (prev !== next && keys.length > 0) {
    const node: BrowserStateDeltaNode = {
      prev: new WeakRef(prev),
      keys,
      prevNode: browserStateDeltas.get(prev),
    }
    // Sever chain beyond MAX_DELTA_HOPS so node metadata stays bounded while WeakRef lets old snapshots GC.
    let cursor: BrowserStateDeltaNode | undefined = node
    for (let depth = 1; depth < MAX_DELTA_HOPS && cursor.prevNode; depth++) {
      cursor = cursor.prevNode
    }
    if (cursor.prevNode) cursor.prevNode = undefined
    browserStateDeltas.set(next, node)
  }
  return next
}

function collectChangedKeys(
  prev: BrowserStatesMap | undefined,
  next: BrowserStatesMap
): Set<string> | null {
  if (!prev) return null
  if (prev === next) return new Set()
  const changed = new Set<string>()
  let node = browserStateDeltas.get(next)
  let hops = 0
  while (node && hops < MAX_DELTA_HOPS) {
    for (const key of node.keys) changed.add(key)
    if (node.prev.deref() === prev) return changed
    node = node.prevNode
    hops++
  }
  return null
}

function sanitizeSegment(value: string): string {
  return value.replaceAll(FIELD_SEP, ' ').replaceAll(RECORD_SEP, ' ')
}

function extractGrams(search: string): Set<string> {
  const grams = new Set<string>()
  const chars = [...search]
  for (let i = 0; i < chars.length; i++) {
    const uni = chars[i]
    grams.add(uni)
    if (i + 1 < chars.length) grams.add(uni + chars[i + 1])
  }
  return grams
}

interface IndexedEntry<T> {
  signature: string
  item: T
  search: string
  grams: Set<string>
}

/** Incrementally maintained inverted gram index: updates only changed keys in O(Δ). */
export class IncrementalTabIndex<K extends string, T> {
  private readonly records = new Map<K, IndexedEntry<T>>()
  private readonly byGram = new Map<string, Set<K>>()
  private updates = 0

  get updateCount(): number {
    return this.updates
  }

  get size(): number {
    return this.records.size
  }

  upsert(key: K, signature: string, build: () => { item: T; terms: string[] }): boolean {
    const existing = this.records.get(key)
    if (existing && existing.signature === signature) return false
    if (existing) this.detachGrams(key, existing.grams)
    const { item, terms } = build()
    const search = terms.join(FIELD_SEP).toLocaleLowerCase()
    const grams = extractGrams(search)
    for (const gram of grams) {
      let bucket = this.byGram.get(gram)
      if (!bucket) {
        bucket = new Set()
        this.byGram.set(gram, bucket)
      }
      bucket.add(key)
    }
    this.records.set(key, { signature, item, search, grams })
    this.updates++
    return true
  }

  remove(key: K): boolean {
    const existing = this.records.get(key)
    if (!existing) return false
    this.detachGrams(key, existing.grams)
    this.records.delete(key)
    this.updates++
    return true
  }

  clear(): void {
    this.records.clear()
    this.byGram.clear()
  }

  getItem(key: K): T | undefined {
    return this.records.get(key)?.item
  }

  keys(): IterableIterator<K> {
    return this.records.keys()
  }

  private detachGrams(key: K, grams: Set<string>): void {
    for (const gram of grams) {
      const bucket = this.byGram.get(gram)
      if (!bucket) continue
      bucket.delete(key)
      if (bucket.size === 0) this.byGram.delete(gram)
    }
  }

  search(query: string, limit = Infinity, accept?: (key: K) => boolean): T[] {
    const needle = query.trim().toLocaleLowerCase()
    const hits: T[] = []
    if (!needle) {
      for (const [key, entry] of this.records) {
        if (accept && !accept(key)) continue
        hits.push(entry.item)
        if (hits.length >= limit) break
      }
      return hits
    }
    const chars = [...needle]
    if (chars.length <= 2) {
      const bucket = this.byGram.get(needle)
      if (!bucket) return []
      for (const key of bucket) {
        if (accept && !accept(key)) continue
        const entry = this.records.get(key)
        if (entry) {
          hits.push(entry.item)
          if (hits.length >= limit) break
        }
      }
      return hits
    }
    const buckets: Set<K>[] = []
    const seenGrams = new Set<string>()
    for (let i = 0; i + 1 < chars.length; i++) {
      const gram = chars[i] + chars[i + 1]
      if (seenGrams.has(gram)) continue
      seenGrams.add(gram)
      const bucket = this.byGram.get(gram)
      if (!bucket) return []
      buckets.push(bucket)
    }
    if (!buckets.length) return []
    buckets.sort((left, right) => left.size - right.size)
    const smallest = buckets[0]
    outer: for (const key of smallest) {
      if (accept && !accept(key)) continue
      for (let i = 1; i < buckets.length; i++) {
        if (!buckets[i].has(key)) continue outer
      }
      const entry = this.records.get(key)
      if (entry && entry.search.includes(needle)) {
        hits.push(entry.item)
        if (hits.length >= limit) break
      }
    }
    return hits
  }
}

/** Build an inverted gram index lazily on first query for sublinear tab lookup. */
export function tabSearch<T>(load: () => Array<{ item: T; terms: string[] }>, limit = Infinity) {
  let index: IncrementalTabIndex<string, T> | undefined
  const ensureIndex = () => {
    if (index) return index
    index = new IncrementalTabIndex<string, T>()
    const items = load()
    for (let i = 0; i < items.length; i++) {
      const entry = items[i]
      index.upsert(String(i), String(i), () => entry)
    }
    return index
  }
  return (query: string) => ensureIndex().search(query, limit)
}

function buildMentionEntry(
  tab: RightWorkspaceBrowserState | undefined,
  category: string
): {
  signature: string
  build: () => { item: ComposerExternalMentionCandidate; terms: string[] }
} | null {
  if (
    !tab?.nativeLabel ||
    !tab.documentId ||
    tab.activity === 'handoff' ||
    tab.developmentPreview ||
    tab.isLoading ||
    !tab.documentId.startsWith(tab.nativeLabel + '@') ||
    !tab.url ||
    !/^https?:\/\//i.test(tab.url) ||
    !URL.canParse(tab.url)
  ) {
    return null
  }
  const host = new URL(tab.url).host
  const title =
    sanitizeSegment(tab.customTitle || tab.title || host)
      .replace(/[[\]\\\r\n]/g, ' ')
      .trim()
      .slice(0, 120) || host
  const id = sanitizeSegment(tab.nativeLabel)
  const documentId = sanitizeSegment(tab.documentId)
  const cleanHost = sanitizeSegment(host)
  const signature = [id, documentId, title, cleanHost, category].join(FIELD_SEP)
  return {
    signature,
    build: () => {
      const href =
        'wework-browser://tab?tabId=' +
        encodeURIComponent(id) +
        '&documentId=' +
        encodeURIComponent(documentId).replace('%40', '@')
      return {
        terms: [title, category, cleanHost, 'browser'],
        item: {
          type: 'browser',
          id,
          title,
          metaLabel: category + ' · ' + cleanHost,
          reference: '[@' + title + '](' + href + ')',
          testId: 'browser-mention-' + id,
        },
      }
    },
  }
}

export interface BrowserMentionIndex {
  readonly updateCount: number
  search(
    states: BrowserStatesMap,
    category: string,
    query: string
  ): ComposerExternalMentionCandidate[]
}

/** Create a persistent incremental browser-mention index that only updates changed tabs in O(Δ). */
export function createBrowserMentionIndex(limit = BROWSER_MENTION_LIMIT): BrowserMentionIndex {
  const index = new IncrementalTabIndex<string, ComposerExternalMentionCandidate>()
  const lastRefs = new Map<string, RightWorkspaceBrowserState | undefined>()
  let lastStates: BrowserStatesMap | undefined
  let lastCategory: string | undefined

  const syncKey = (key: string, tab: RightWorkspaceBrowserState | undefined, category: string) => {
    const entry = buildMentionEntry(tab, category)
    if (!entry) {
      index.remove(key)
    } else {
      index.upsert(key, entry.signature, entry.build)
    }
    if (tab === undefined) lastRefs.delete(key)
    else lastRefs.set(key, tab)
  }

  const sync = (states: BrowserStatesMap, category: string) => {
    if (states === lastStates && category === lastCategory) return
    const categoryChanged = category !== lastCategory
    const deltaKeys = categoryChanged ? null : collectChangedKeys(lastStates, states)
    if (deltaKeys) {
      for (const key of deltaKeys) {
        const tab = states[key as BrowserTabKey]
        if (lastRefs.get(key) === tab) continue
        syncKey(key, tab, category)
      }
    } else {
      for (const key of Object.keys(states)) {
        const tab = states[key as BrowserTabKey]
        if (!categoryChanged && lastRefs.get(key) === tab) continue
        syncKey(key, tab, category)
      }
      for (const key of [...lastRefs.keys()]) {
        if (!(key in states)) syncKey(key, undefined, category)
      }
    }
    lastStates = states
    lastCategory = category
  }

  return {
    get updateCount() {
      return index.updateCount
    },
    search(states: BrowserStatesMap, category: string, query: string) {
      sync(states, category)
      return index.search(query, limit)
    },
  }
}

export function browserMentionTabsKey(states: BrowserStatesMap): string {
  const records: string[] = []
  for (const tab of Object.values(states)) {
    const entry = buildMentionEntry(tab, '')
    if (entry) records.push(entry.signature)
  }
  return records.join(RECORD_SEP)
}

export function browserTabMentionsFromKey(serialized: string, category: string) {
  return tabSearch<ComposerExternalMentionCandidate>(() => {
    if (!serialized) return []
    const items: Array<{ item: ComposerExternalMentionCandidate; terms: string[] }> = []
    for (const record of serialized.split(RECORD_SEP)) {
      const [id, documentId, title, host] = record.split(FIELD_SEP)
      if (!id || !documentId || !title || !host) continue
      const href =
        'wework-browser://tab?tabId=' +
        encodeURIComponent(id) +
        '&documentId=' +
        encodeURIComponent(documentId).replace('%40', '@')
      items.push({
        terms: [title, category, host, 'browser'],
        item: {
          type: 'browser',
          id,
          title,
          metaLabel: category + ' · ' + host,
          reference: '[@' + title + '](' + href + ')',
          testId: 'browser-mention-' + id,
        },
      })
    }
    return items
  }, BROWSER_MENTION_LIMIT)
}

export function browserTabMentions(states: BrowserStatesMap, category: string) {
  return browserTabMentionsFromKey(browserMentionTabsKey(states), category)
}

export interface BrowserSwitchTabIndex<T extends string> {
  readonly updateCount: number
  search(
    openTabs: readonly T[],
    activeView: string,
    states: BrowserStatesMap,
    query: string
  ): Array<{ id: T; title: string; url: string }>
}

/** Create a persistent incremental switch-tab index that excludes activeView at query time in O(1). */
export function createBrowserSwitchTabIndex<T extends string>(
  isBrowserTab: (tab: T) => tab is T & BrowserTabKey,
  limit = 4
): BrowserSwitchTabIndex<T> {
  const index = new IncrementalTabIndex<T, { id: T; title: string; url: string }>()
  const lastRefs = new Map<T, RightWorkspaceBrowserState | undefined>()
  let lastStates: BrowserStatesMap | undefined
  let lastOpenTabs: readonly T[] | undefined
  let openTabSet = new Set<T>()

  const syncKey = (key: T, state: RightWorkspaceBrowserState | undefined) => {
    if (!state?.url || state.developmentPreview || state.activity === 'handoff') {
      index.remove(key)
    } else {
      const title = sanitizeSegment(state.customTitle || state.title || state.url)
      const url = sanitizeSegment(state.url)
      const signature = title + FIELD_SEP + url
      index.upsert(key, signature, () => ({
        terms: [title, url],
        item: { id: key, title, url },
      }))
    }
    if (state === undefined) lastRefs.delete(key)
    else lastRefs.set(key, state)
  }

  const sync = (openTabs: readonly T[], states: BrowserStatesMap) => {
    if (openTabs !== lastOpenTabs) {
      openTabSet = new Set(openTabs.filter(isBrowserTab))
      lastOpenTabs = openTabs
    }
    if (states === lastStates) return
    const deltaKeys = collectChangedKeys(lastStates, states)
    if (deltaKeys) {
      for (const rawKey of deltaKeys) {
        const key = rawKey as T
        if (!isBrowserTab(key)) continue
        const state = states[key]
        if (lastRefs.get(key) === state) continue
        syncKey(key, state)
      }
    } else {
      for (const rawKey of Object.keys(states)) {
        const key = rawKey as T
        if (!isBrowserTab(key)) continue
        const state = states[key]
        if (lastRefs.get(key) === state) continue
        syncKey(key, state)
      }
      for (const key of [...lastRefs.keys()]) {
        if (!(key in states)) syncKey(key, undefined)
      }
    }
    lastStates = states
  }

  return {
    get updateCount() {
      return index.updateCount
    },
    search(openTabs: readonly T[], activeView: string, states: BrowserStatesMap, query: string) {
      sync(openTabs, states)
      if (!query.trim()) {
        const hits: Array<{ id: T; title: string; url: string }> = []
        for (const tab of openTabs) {
          if (tab === activeView || !openTabSet.has(tab)) continue
          const item = index.getItem(tab)
          if (item) {
            hits.push(item)
            if (hits.length >= limit) break
          }
        }
        return hits
      }
      return index.search(query, limit, key => key !== activeView && openTabSet.has(key))
    },
  }
}

export function browserSwitchTabsKey<T extends string>(
  openTabs: readonly T[],
  activeView: T,
  states: BrowserStatesMap,
  isBrowserTab: (tab: T) => tab is T & BrowserTabKey
): string {
  const records: string[] = []
  for (const tab of openTabs) {
    if (tab === activeView || !isBrowserTab(tab)) continue
    const state = states[tab]
    if (!state?.url || state.developmentPreview || state.activity === 'handoff') continue
    const title = sanitizeSegment(state.customTitle || state.title || state.url)
    records.push([sanitizeSegment(tab), title, sanitizeSegment(state.url)].join(FIELD_SEP))
  }
  return records.join(RECORD_SEP)
}

export function browserSwitchTabSearch<T extends string>(serialized: string, limit = 4) {
  return tabSearch<{ id: T; title: string; url: string }>(() => {
    if (!serialized) return []
    const items: Array<{ item: { id: T; title: string; url: string }; terms: string[] }> = []
    for (const record of serialized.split(RECORD_SEP)) {
      const [id, title, url] = record.split(FIELD_SEP)
      if (!id || !url) continue
      items.push({ terms: [title, url], item: { id: id as T, title, url } })
    }
    return items
  }, limit)
}

import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type {
  RightWorkspaceBrowserState,
  RightWorkspacePanelProps,
} from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

const FIELD_SEP = '\u0000'
const BROWSER_MENTION_LIMIT = 50
const INDEXED_WINDOW_CHARS = 512
const INDEXED_WINDOW_STRIDE = 256
const MAX_INDEXED_TERM_CHARS = 16_384

type BrowserStatesMap = RightWorkspacePanelProps['browserStates']
type BrowserTabKey = keyof BrowserStatesMap

interface BrowserStateTimeline {
  version: number
  subscribers: Set<WeakRef<Map<string, number>>>
}

const stateTimelines = new WeakMap<BrowserStatesMap, BrowserStateTimeline>()
const stateVersions = new WeakMap<BrowserStatesMap, number>()

function ensureTimeline(states: BrowserStatesMap): {
  timeline: BrowserStateTimeline
  version: number
} {
  let timeline = stateTimelines.get(states)
  let version = stateVersions.get(states)
  if (!timeline || version === undefined) {
    timeline = { version: 0, subscribers: new Set() }
    version = 0
    stateTimelines.set(states, timeline)
    stateVersions.set(states, version)
  }
  return { timeline, version }
}

/** Record changed tab keys between consecutive immutable browserStates snapshots for unbounded O(Δ) index sync. */
export function recordBrowserStatesDelta<T extends BrowserStatesMap>(
  prev: BrowserStatesMap,
  next: T,
  keys: readonly string[]
): T {
  if (prev === next || keys.length === 0) return next
  const prevTimeline = stateTimelines.get(prev)
  const prevVersion = stateVersions.get(prev)
  let timeline: BrowserStateTimeline
  if (prevTimeline && prevVersion === prevTimeline.version) {
    timeline = prevTimeline
    timeline.version += 1
  } else {
    timeline = { version: 1, subscribers: new Set() }
    if (!prevTimeline) {
      stateTimelines.set(prev, timeline)
      stateVersions.set(prev, 0)
    }
  }
  stateTimelines.set(next, timeline)
  stateVersions.set(next, timeline.version)
  for (const subscriberRef of timeline.subscribers) {
    const pending = subscriberRef.deref()
    if (!pending) {
      timeline.subscribers.delete(subscriberRef)
      continue
    }
    for (const key of keys) pending.set(key, timeline.version)
  }
  return next
}

function sanitizeSegment(value: string): string {
  return value.replaceAll(FIELD_SEP, ' ')
}

function normalizeIndexedTerm(value: string): string {
  const clean = sanitizeSegment(value)
  return clean.length <= MAX_INDEXED_TERM_CHARS ? clean : clean.slice(0, MAX_INDEXED_TERM_CHARS)
}

function suffixOffsets(text: string): number[] {
  const offsets: number[] = []
  for (let offset = 0; offset < text.length; ) {
    const code = text.codePointAt(offset)!
    if (code !== 0) offsets.push(offset)
    offset += code > 0xffff ? 2 : 1
  }
  return offsets
}

function compareSuffixes(textA: string, offA: number, textB: string, offB: number): number {
  let i = offA
  let j = offB
  const lenA = textA.length
  const lenB = textB.length
  while (i < lenA && j < lenB) {
    const ca = textA.charCodeAt(i)
    const cb = textB.charCodeAt(j)
    if (ca !== cb) return ca < cb ? -1 : 1
    i++
    j++
  }
  const remA = lenA - i
  const remB = lenB - j
  return remA < remB ? -1 : remA > remB ? 1 : 0
}

function suffixStartsWith(text: string, offset: number, needle: string): boolean {
  if (text.length - offset < needle.length) return false
  for (let i = 0; i < needle.length; i++) {
    if (text.charCodeAt(offset + i) !== needle.charCodeAt(i)) return false
  }
  return true
}

interface SuffixNode<K extends string> {
  key: K
  text: string
  offset: number
  height: number
  left: SuffixNode<K> | null
  right: SuffixNode<K> | null
}

function suffixHeight<K extends string>(node: SuffixNode<K> | null): number {
  return node ? node.height : 0
}

function updateSuffixHeight<K extends string>(node: SuffixNode<K>): void {
  const left = suffixHeight(node.left)
  const right = suffixHeight(node.right)
  node.height = (left > right ? left : right) + 1
}

function rotateSuffixRight<K extends string>(y: SuffixNode<K>): SuffixNode<K> {
  const x = y.left!
  y.left = x.right
  updateSuffixHeight(y)
  x.right = y
  updateSuffixHeight(x)
  return x
}

function rotateSuffixLeft<K extends string>(x: SuffixNode<K>): SuffixNode<K> {
  const y = x.right!
  x.right = y.left
  updateSuffixHeight(x)
  y.left = x
  updateSuffixHeight(y)
  return y
}

function rebalanceSuffix<K extends string>(node: SuffixNode<K>): SuffixNode<K> {
  const balance = suffixHeight(node.left) - suffixHeight(node.right)
  if (balance > 1) {
    if (suffixHeight(node.left!.left) < suffixHeight(node.left!.right)) {
      node.left = rotateSuffixLeft(node.left!)
    }
    return rotateSuffixRight(node)
  }
  if (balance < -1) {
    if (suffixHeight(node.right!.right) < suffixHeight(node.right!.left)) {
      node.right = rotateSuffixRight(node.right!)
    }
    return rotateSuffixLeft(node)
  }
  updateSuffixHeight(node)
  return node
}

function compareSuffixEntries<K extends string>(
  textA: string,
  offA: number,
  keyA: K,
  textB: string,
  offB: number,
  keyB: K
): number {
  const cmp = compareSuffixes(textA, offA, textB, offB)
  if (cmp !== 0) return cmp
  if (keyA !== keyB) return keyA < keyB ? -1 : 1
  return offA - offB
}

function insertSuffixNode<K extends string>(
  node: SuffixNode<K> | null,
  key: K,
  text: string,
  offset: number
): SuffixNode<K> {
  if (!node) return { key, text, offset, height: 1, left: null, right: null }
  const cmp = compareSuffixEntries(text, offset, key, node.text, node.offset, node.key)
  if (cmp === 0) return node
  if (cmp < 0) node.left = insertSuffixNode(node.left, key, text, offset)
  else node.right = insertSuffixNode(node.right, key, text, offset)
  return rebalanceSuffix(node)
}

function detachMinSuffix<K extends string>(
  node: SuffixNode<K>
): { min: SuffixNode<K>; rest: SuffixNode<K> | null } {
  if (!node.left) return { min: node, rest: node.right }
  const { min, rest } = detachMinSuffix(node.left)
  node.left = rest
  return { min, rest: rebalanceSuffix(node) }
}

function deleteSuffixNode<K extends string>(
  node: SuffixNode<K> | null,
  key: K,
  text: string,
  offset: number
): SuffixNode<K> | null {
  if (!node) return null
  const cmp = compareSuffixEntries(text, offset, key, node.text, node.offset, node.key)
  if (cmp < 0) {
    node.left = deleteSuffixNode(node.left, key, text, offset)
    return rebalanceSuffix(node)
  }
  if (cmp > 0) {
    node.right = deleteSuffixNode(node.right, key, text, offset)
    return rebalanceSuffix(node)
  }
  if (!node.left) return node.right
  if (!node.right) return node.left
  const { min, rest } = detachMinSuffix(node.right)
  min.left = node.left
  min.right = rest
  return rebalanceSuffix(min)
}

interface IndexedEntry<T> {
  signature: string
  item: T
  search: string
  windows: Array<{ text: string; offsets: number[] }>
}

function indexedWindows(text: string): Array<{ text: string; offsets: number[] }> {
  if (!text) return []
  const unique = new Set<string>()
  const windows: string[] = []
  const addWindow = (start: number) => {
    const value = text.slice(start, start + INDEXED_WINDOW_CHARS)
    if (unique.has(value)) return
    unique.add(value)
    windows.push(value)
  }
  if (text.length <= INDEXED_WINDOW_CHARS) {
    addWindow(0)
  } else {
    for (
      let start = 0;
      start + INDEXED_WINDOW_CHARS <= text.length;
      start += INDEXED_WINDOW_STRIDE
    ) {
      addWindow(start)
    }
    addWindow(text.length - INDEXED_WINDOW_CHARS)
  }
  return windows.map(value => ({ text: value, offsets: suffixOffsets(value) }))
}

/** Incrementally maintained AVL suffix index supporting O(log N + k) substring search for any query length. */
export class IncrementalTabIndex<K extends string, T> {
  private readonly records = new Map<K, IndexedEntry<T>>()
  private root: SuffixNode<K> | null = null
  private updates = 0
  private lastVisitedNodes = 0

  get updateCount(): number {
    return this.updates
  }

  get lastSearchVisitedNodes(): number {
    return this.lastVisitedNodes
  }

  get size(): number {
    return this.records.size
  }

  upsert(key: K, signature: string, build: () => { item: T; terms: string[] }): boolean {
    const existing = this.records.get(key)
    if (existing && existing.signature === signature) return false
    if (existing) this.detachSuffixes(key, existing.windows)
    const { item, terms } = build()
    const search = terms.map(normalizeIndexedTerm).join(FIELD_SEP).toLocaleLowerCase()
    const windows = indexedWindows(search)
    for (const window of windows) {
      for (const offset of window.offsets) {
        this.root = insertSuffixNode(this.root, key, window.text, offset)
      }
    }
    this.records.set(key, { signature, item, search, windows })
    this.updates++
    return true
  }

  remove(key: K): boolean {
    const existing = this.records.get(key)
    if (!existing) return false
    this.detachSuffixes(key, existing.windows)
    this.records.delete(key)
    this.updates++
    return true
  }

  getItem(key: K): T | undefined {
    return this.records.get(key)?.item
  }

  private detachSuffixes(key: K, windows: Array<{ text: string; offsets: number[] }>): void {
    for (const window of windows) {
      for (const offset of window.offsets) {
        this.root = deleteSuffixNode(this.root, key, window.text, offset)
      }
    }
  }

  private visitMatches(needle: string, visit: (node: SuffixNode<K>) => boolean): void {
    const stack: SuffixNode<K>[] = []
    let cursor = this.root
    while (cursor) {
      this.lastVisitedNodes++
      if (compareSuffixes(cursor.text, cursor.offset, needle, 0) >= 0) {
        stack.push(cursor)
        cursor = cursor.left
      } else {
        cursor = cursor.right
      }
    }
    while (stack.length > 0) {
      const node = stack.pop()!
      this.lastVisitedNodes++
      if (!suffixStartsWith(node.text, node.offset, needle)) break
      if (visit(node)) break
      let next = node.right
      while (next) {
        stack.push(next)
        next = next.left
      }
    }
  }

  search(query: string, limit = Infinity, accept?: (key: K) => boolean): T[] {
    const needle = query.trim().toLocaleLowerCase()
    const hits: T[] = []
    this.lastVisitedNodes = 0
    if (limit <= 0 || query.includes(FIELD_SEP)) return hits
    if (!needle) {
      for (const [key, entry] of this.records) {
        if (accept && !accept(key)) continue
        hits.push(entry.item)
        if (hits.length >= limit) break
      }
      return hits
    }
    const seen = new Set<K>()
    if (needle.length > INDEXED_WINDOW_STRIDE) {
      const prefix = needle.slice(0, INDEXED_WINDOW_STRIDE)
      this.visitMatches(prefix, node => {
        if (seen.has(node.key)) return false
        seen.add(node.key)
        if (accept && !accept(node.key)) return false
        const entry = this.records.get(node.key)
        if (!entry || !entry.search.includes(needle)) return false
        hits.push(entry.item)
        return hits.length >= limit
      })
      return hits
    }
    this.visitMatches(needle, node => {
      if (seen.has(node.key)) return false
      seen.add(node.key)
      if (accept && !accept(node.key)) return false
      const entry = this.records.get(node.key)
      if (entry) hits.push(entry.item)
      return hits.length >= limit
    })
    return hits
  }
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

class TimelineSyncedIndex {
  private timeline: BrowserStateTimeline | undefined
  private lastVersion = -1
  private pendingKeys = new Map<string, number>()
  private subscriberRef: WeakRef<Map<string, number>> | undefined
  private fullSyncs = 0

  get fullSyncCount(): number {
    return this.fullSyncs
  }

  sync(
    states: BrowserStatesMap,
    forceFull: boolean,
    onKey: (key: string, tab: RightWorkspaceBrowserState | undefined) => void,
    knownKeys: () => IterableIterator<string>
  ): void {
    const { timeline, version } = ensureTimeline(states)
    if (!forceFull && timeline === this.timeline) {
      if (version === this.lastVersion) return
      if (version > this.lastVersion) {
        const dirty = [...this.pendingKeys.entries()]
        for (const [key, changedAt] of dirty) {
          if (changedAt <= version) this.pendingKeys.delete(key)
          onKey(key, states[key as BrowserTabKey])
        }
        this.lastVersion = version
        return
      }
    }
    this.fullSyncs++
    this.detachTimeline()
    if (version === timeline.version) {
      this.attachTimeline(timeline)
    }
    for (const key of Object.keys(states)) {
      onKey(key, states[key as BrowserTabKey])
    }
    for (const key of [...knownKeys()]) {
      if (!(key in states)) onKey(key, undefined)
    }
    this.lastVersion = version
  }

  private detachTimeline(): void {
    if (this.timeline && this.subscriberRef) {
      this.timeline.subscribers.delete(this.subscriberRef)
    }
    this.timeline = undefined
    this.subscriberRef = undefined
    this.pendingKeys = new Map()
  }

  private attachTimeline(timeline: BrowserStateTimeline): void {
    this.timeline = timeline
    this.pendingKeys = new Map()
    this.subscriberRef = new WeakRef(this.pendingKeys)
    timeline.subscribers.add(this.subscriberRef)
  }
}

export interface BrowserMentionIndex {
  readonly updateCount: number
  readonly fullSyncCount: number
  readonly lastSearchVisitedNodes: number
  sync(states: BrowserStatesMap, category: string): void
  search(query: string): ComposerExternalMentionCandidate[]
}

/** Create a persistent incremental browser-mention index with unbounded O(Δ) sync and O(log N + k) search. */
export function createBrowserMentionIndex(limit = BROWSER_MENTION_LIMIT): BrowserMentionIndex {
  const index = new IncrementalTabIndex<string, ComposerExternalMentionCandidate>()
  const tracker = new TimelineSyncedIndex()
  const lastRefs = new Map<string, RightWorkspaceBrowserState | undefined>()
  let lastCategory: string | undefined

  const syncKey = (
    key: string,
    tab: RightWorkspaceBrowserState | undefined,
    category: string,
    categoryChanged: boolean
  ) => {
    if (!categoryChanged && lastRefs.get(key) === tab) return
    const entry = buildMentionEntry(tab, category)
    if (!entry) index.remove(key)
    else index.upsert(key, entry.signature, entry.build)
    if (tab === undefined) lastRefs.delete(key)
    else lastRefs.set(key, tab)
  }

  const sync = (states: BrowserStatesMap, category: string) => {
    const categoryChanged = lastCategory !== undefined && category !== lastCategory
    tracker.sync(
      states,
      categoryChanged,
      (key, tab) => syncKey(key, tab, category, categoryChanged),
      () => lastRefs.keys()
    )
    lastCategory = category
  }

  return {
    get updateCount() {
      return index.updateCount
    },
    get fullSyncCount() {
      return tracker.fullSyncCount
    },
    get lastSearchVisitedNodes() {
      return index.lastSearchVisitedNodes
    },
    sync,
    search: query => index.search(query, limit),
  }
}

export interface BrowserSwitchTabIndex<T extends string> {
  readonly updateCount: number
  readonly fullSyncCount: number
  readonly lastSearchVisitedNodes: number
  sync(states: BrowserStatesMap): void
  search(activeView: string, query: string): Array<{ id: T; title: string; url: string }>
}

/** Create a persistent incremental switch-tab index with unbounded O(Δ) sync and O(log N + k) search. */
export function createBrowserSwitchTabIndex<T extends string>(
  isBrowserTab: (tab: T) => tab is T & BrowserTabKey,
  limit = 4
): BrowserSwitchTabIndex<T> {
  const index = new IncrementalTabIndex<T, { id: T; title: string; url: string }>()
  const tracker = new TimelineSyncedIndex()
  const lastRefs = new Map<T, RightWorkspaceBrowserState | undefined>()

  const syncKey = (rawKey: string, state: RightWorkspaceBrowserState | undefined) => {
    const key = rawKey as T
    if (!isBrowserTab(key)) return
    if (lastRefs.get(key) === state) return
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

  const sync = (states: BrowserStatesMap) => {
    tracker.sync(states, false, syncKey, () => lastRefs.keys())
  }

  return {
    get updateCount() {
      return index.updateCount
    },
    get fullSyncCount() {
      return tracker.fullSyncCount
    },
    get lastSearchVisitedNodes() {
      return index.lastSearchVisitedNodes
    },
    sync,
    search: (activeView, query) => index.search(query, limit, key => key !== activeView),
  }
}

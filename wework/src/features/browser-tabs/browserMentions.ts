import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type {
  RightWorkspaceBrowserState,
  RightWorkspacePanelProps,
} from '@/components/layout/workspace-panels/RightWorkspacePanel.types'
import { HotSuffixIndex, type SuffixState } from './browserMentionSuffixIndex'

const FIELD_SEP = '\u0000'
const BROWSER_MENTION_LIMIT = 50
// Bound per-tab indexing work while covering URLs well beyond the old 512-character edge window.
const MAX_INDEXED_TERM_CHARS = 16_384
const GRAM_TWO_UNIT = 0x10000
const GRAM_THREE_HIGH_UNIT = 0x100000000
// Cold buckets stay bounded at 64 keys; hot buckets index remaining states in ordered suffix indexes.
const COLD_BUCKET_LIMIT = 64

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
  const clean = sanitizeSegment(value).toLocaleLowerCase()
  return clean.length <= MAX_INDEXED_TERM_CHARS ? clean : clean.slice(0, MAX_INDEXED_TERM_CHARS)
}

interface HotText<K extends string> extends SuffixState<K> {
  /** Hot 4-gram buckets this text state is indexed in, keyed by gram. */
  hotBuckets: Map<string, HotSuffixIndex<K>>
}

type ShortBuckets<K extends string> = K | Set<K>

interface HotFourGramBucket<K extends string> {
  cold: Set<K>
  suffixes: HotSuffixIndex<K>
}

type FourGramBuckets<K extends string> = K | Set<K> | HotFourGramBucket<K>

function isHotFourGram<K extends string>(
  bucket: FourGramBuckets<K>
): bucket is HotFourGramBucket<K> {
  return typeof bucket === 'object' && !(bucket instanceof Set)
}

function addToBucket<K extends string>(
  bucket: ShortBuckets<K> | undefined,
  key: K
): ShortBuckets<K> {
  if (bucket === undefined) return key
  if (typeof bucket === 'string') return bucket === key ? bucket : new Set([bucket, key])
  bucket.add(key)
  return bucket
}

function removeFromBucket<K extends string>(
  bucket: ShortBuckets<K>,
  key: K
): ShortBuckets<K> | undefined {
  if (typeof bucket === 'string') return bucket === key ? undefined : bucket
  bucket.delete(key)
  if (bucket.size === 0) return undefined
  if (bucket.size === 1) return bucket.values().next().value as K
  return bucket
}

interface IndexedEntry<T> {
  signature: string
  item: T
  search: string
  texts: string[]
}

function gramTwo(first: number, second: number): number {
  return first * GRAM_TWO_UNIT + second
}

function gramThree(first: number, second: number, third: number): number {
  return first * GRAM_THREE_HIGH_UNIT + second * GRAM_TWO_UNIT + third
}

function collectGrams(terms: readonly string[]): { short: Set<number>; four: Set<string> } {
  const short = new Set<number>()
  const four = new Set<string>()
  for (const text of terms) {
    for (let i = 0; i < text.length; i++) {
      const first = text.charCodeAt(i)
      if (first !== 0) short.add(first)
      if (i + 1 < text.length) {
        const second = text.charCodeAt(i + 1)
        if (first !== 0 && second !== 0) short.add(gramTwo(first, second))
      }
      if (i + 2 < text.length) {
        const second = text.charCodeAt(i + 1)
        const third = text.charCodeAt(i + 2)
        if (first !== 0 && second !== 0 && third !== 0) short.add(gramThree(first, second, third))
      }
      if (i + 3 < text.length) four.add(text.slice(i, i + 4))
    }
  }
  return { short, four }
}

function threeGramAt(text: string, offset: number): number {
  return gramThree(
    text.charCodeAt(offset),
    text.charCodeAt(offset + 1),
    text.charCodeAt(offset + 2)
  )
}

/** Incrementally maintained n-gram index with bounded cold buckets and ordered 4-gram suffix indexes. */
export class IncrementalTabIndex<K extends string, T> {
  private readonly records = new Map<K, IndexedEntry<T>>()
  private readonly byShortGram = new Map<number, ShortBuckets<K>>()
  private readonly byFourGram = new Map<string, FourGramBuckets<K>>()
  private readonly textStates = new Map<string, HotText<K>>()
  private nextTextId = 0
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
    const { item, terms } = build()
    const nextTexts = [...new Set(terms.map(normalizeIndexedTerm))].filter(Boolean)
    const search = nextTexts.join(FIELD_SEP)
    const oldTexts = existing?.texts ?? []
    const oldGrams = existing
      ? collectGrams(oldTexts)
      : { short: new Set<number>(), four: new Set<string>() }
    const nextGrams = collectGrams(nextTexts)

    const nextTextSet = new Set(nextTexts)
    for (const text of oldTexts) {
      if (!nextTextSet.has(text)) this.releaseTextStateKey(text, key)
    }
    for (const gram of oldGrams.short) {
      if (!nextGrams.short.has(gram)) this.removeShortGram(key, gram)
    }
    for (const gram of oldGrams.four) {
      if (!nextGrams.four.has(gram)) this.removeFourGram(key, gram)
    }

    for (const gram of nextGrams.short) {
      if (!oldGrams.short.has(gram)) this.addShortGram(key, gram)
    }
    for (const gram of nextGrams.four) {
      if (oldGrams.four.has(gram)) continue
      this.byFourGram.set(gram, this.addFourGram(key, gram))
    }

    for (const text of nextTexts) {
      let state = this.textStates.get(text)
      if (!state) {
        state = { id: this.nextTextId++, text, keys: new Set(), hotBuckets: new Map() }
        this.textStates.set(text, state)
      }
      state.keys.add(key)
      this.indexHotTextState(state)
    }
    this.records.set(key, { signature, item, search, texts: nextTexts })
    this.updates++
    return true
  }

  remove(key: K): boolean {
    const existing = this.records.get(key)
    if (!existing) return false
    for (const text of existing.texts) this.releaseTextStateKey(text, key)
    const oldGrams = collectGrams(existing.texts)
    for (const gram of oldGrams.short) this.removeShortGram(key, gram)
    for (const gram of oldGrams.four) this.removeFourGram(key, gram)
    this.records.delete(key)
    this.updates++
    return true
  }

  getItem(key: K): T | undefined {
    return this.records.get(key)?.item
  }

  private addShortGram(key: K, gram: number): void {
    this.byShortGram.set(gram, addToBucket(this.byShortGram.get(gram), key))
  }

  private removeShortGram(key: K, gram: number): void {
    const bucket = this.byShortGram.get(gram)
    if (!bucket) return
    const next = removeFromBucket(bucket, key)
    if (next === undefined) this.byShortGram.delete(gram)
    else this.byShortGram.set(gram, next)
  }

  private releaseTextStateKey(text: string, key: K): void {
    const state = this.textStates.get(text)
    if (!state) return
    state.keys.delete(key)
    if (state.keys.size > 0) return
    this.textStates.delete(text)
    for (const [gram, suffixes] of state.hotBuckets) {
      suffixes.removeState(state)
      const bucket = this.byFourGram.get(gram)
      if (bucket && isHotFourGram(bucket)) this.deleteEmptyHotBucket(gram, bucket)
    }
    state.hotBuckets.clear()
  }

  private deleteEmptyHotBucket(gram: string, bucket: HotFourGramBucket<K>): void {
    if (bucket.cold.size === 0 && bucket.suffixes.size === 0) {
      if (this.byFourGram.get(gram) === bucket) this.byFourGram.delete(gram)
    }
  }

  private indexHotTextState(state: HotText<K>): void {
    const { text } = state
    const occurrences = new Map<string, number[]>()
    for (let offset = 0; offset + 3 < text.length; offset++) {
      const gram = text.slice(offset, offset + 4)
      if (state.hotBuckets.has(gram)) continue
      const bucket = this.byFourGram.get(gram)
      if (!bucket || !isHotFourGram(bucket)) continue
      let offsets = occurrences.get(gram)
      if (!offsets) occurrences.set(gram, (offsets = []))
      offsets.push(offset)
    }
    if (occurrences.size === 0) return
    for (const [gram, offsets] of occurrences) {
      const bucket = this.byFourGram.get(gram)
      if (!bucket || !isHotFourGram(bucket)) continue
      bucket.suffixes.addState(state, offsets)
      state.hotBuckets.set(gram, bucket.suffixes)
    }
  }

  private addFourGram(key: K, gram: string): FourGramBuckets<K> {
    const bucket = this.byFourGram.get(gram)
    if (bucket === undefined) return key
    if (typeof bucket === 'string') return bucket === key ? bucket : new Set([bucket, key])
    if (bucket instanceof Set) {
      if (bucket.has(key)) return bucket
      if (bucket.size >= COLD_BUCKET_LIMIT) {
        return {
          cold: bucket,
          suffixes: new HotSuffixIndex<K>(),
        }
      }
      bucket.add(key)
      return bucket
    }
    return bucket
  }

  private removeFourGram(key: K, gram: string): void {
    const bucket = this.byFourGram.get(gram)
    if (!bucket) return
    if (typeof bucket === 'string') {
      if (bucket === key) this.byFourGram.delete(gram)
      return
    }
    if (bucket instanceof Set) {
      const next = removeFromBucket(bucket, key)
      if (next === undefined) this.byFourGram.delete(gram)
      else this.byFourGram.set(gram, next)
      return
    }
    bucket.cold.delete(key)
    this.deleteEmptyHotBucket(gram, bucket)
  }

  private collectShortMatches(
    bucket: ShortBuckets<K>,
    limit: number,
    accept: ((key: K) => boolean) | undefined,
    hits: T[]
  ): T[] {
    const visit = (key: K): boolean => {
      this.lastVisitedNodes++
      if (accept && !accept(key)) return false
      const entry = this.records.get(key)
      if (!entry) return false
      hits.push(entry.item)
      return hits.length >= limit
    }
    if (typeof bucket === 'string') {
      visit(bucket)
      return hits
    }
    for (const key of bucket) {
      if (visit(key)) break
    }
    return hits
  }

  private collectStateKeys(
    state: SuffixState<K>,
    limit: number,
    accept: ((key: K) => boolean) | undefined,
    seen: Set<K>,
    hits: T[]
  ): boolean {
    for (const key of state.keys) {
      this.lastVisitedNodes++
      if (seen.has(key) || (accept && !accept(key))) continue
      const entry = this.records.get(key)
      if (!entry) continue
      seen.add(key)
      hits.push(entry.item)
      if (hits.length >= limit) return true
    }
    return false
  }

  private collectFourGramMatches(
    bucket: FourGramBuckets<K>,
    needle: string,
    limit: number,
    accept: ((key: K) => boolean) | undefined,
    hits: T[]
  ): T[] {
    if (!isHotFourGram(bucket)) {
      const exact = needle.length === 4
      const visit = (key: K): boolean => {
        this.lastVisitedNodes++
        if (accept && !accept(key)) return false
        const entry = this.records.get(key)
        if (entry && (exact || entry.search.includes(needle))) {
          hits.push(entry.item)
          return hits.length >= limit
        }
        return false
      }
      if (typeof bucket === 'string') {
        visit(bucket)
        return hits
      }
      for (const key of bucket) {
        if (visit(key)) break
      }
      return hits
    }
    const seen = new Set<K>()
    for (const key of bucket.cold) {
      this.lastVisitedNodes++
      if (accept && !accept(key)) continue
      const entry = this.records.get(key)
      if (entry && (needle.length === 4 || entry.search.includes(needle))) {
        seen.add(key)
        hits.push(entry.item)
        if (hits.length >= limit) return hits
      }
    }
    if (needle.length === 4) {
      for (const state of bucket.suffixes.states()) {
        if (this.collectStateKeys(state, limit, accept, seen, hits)) return hits
      }
      return hits
    }
    this.lastVisitedNodes += bucket.suffixes.queryPrefix(needle, state =>
      this.collectStateKeys(state, limit, accept, seen, hits)
    )
    return hits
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
    if (needle.length > MAX_INDEXED_TERM_CHARS) return hits
    if (needle.length <= 3) {
      const gram =
        needle.length === 1
          ? needle.charCodeAt(0)
          : needle.length === 2
            ? gramTwo(needle.charCodeAt(0), needle.charCodeAt(1))
            : threeGramAt(needle, 0)
      const bucket = this.byShortGram.get(gram)
      return bucket === undefined ? hits : this.collectShortMatches(bucket, limit, accept, hits)
    }
    if (needle.length === 4) {
      const bucket = this.byFourGram.get(needle)
      return bucket ? this.collectFourGramMatches(bucket, needle, limit, accept, hits) : hits
    }
    const firstBucket = this.byFourGram.get(needle.slice(0, 4))
    if (!firstBucket) return hits
    if (!isHotFourGram(firstBucket)) {
      return this.collectFourGramMatches(firstBucket, needle, limit, accept, hits)
    }
    for (let offset = 1; offset + 3 < needle.length; offset++) {
      const bucket = this.byFourGram.get(needle.slice(offset, offset + 4))
      if (!bucket) return hits
      if (!isHotFourGram(bucket)) {
        return this.collectFourGramMatches(bucket, needle, limit, accept, hits)
      }
    }
    return this.collectFourGramMatches(firstBucket, needle, limit, accept, hits)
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
  const parsed = new URL(tab.url)
  const host = parsed.host
  const fullTitle = sanitizeSegment(tab.customTitle || tab.title || host)
    .replace(/[[\]\\\r\n]/g, ' ')
    .trim()
  const title = fullTitle.slice(0, 120) || host
  const id = sanitizeSegment(tab.nativeLabel)
  const documentId = sanitizeSegment(tab.documentId)
  const cleanHost = sanitizeSegment(host)
  const searchableUrl = sanitizeSegment(
    parsed.origin + parsed.pathname + parsed.search + parsed.hash
  )
  const signature = [id, documentId, fullTitle, cleanHost, category, searchableUrl].join(FIELD_SEP)
  return {
    signature,
    build: () => {
      const href =
        'wework-browser://tab?tabId=' +
        encodeURIComponent(id) +
        '&documentId=' +
        encodeURIComponent(documentId).replace('%40', '@')
      return {
        terms: [fullTitle, category, cleanHost, searchableUrl, 'browser'],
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
    if (timeline === this.timeline) {
      if (version < this.lastVersion) return
      if (!forceFull) {
        if (version === this.lastVersion) return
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

/** Create a persistent incremental mention index with O(Δ) sync and exact high-frequency fallback search. */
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

/** Create a persistent incremental switch-tab index with O(Δ) sync and exact high-frequency fallback search. */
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
      const signature = title === url ? title : title + FIELD_SEP + url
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

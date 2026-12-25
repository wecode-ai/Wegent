import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type {
  RightWorkspaceBrowserState,
  RightWorkspacePanelProps,
} from '@/components/layout/workspace-panels/RightWorkspacePanel.types'
import { HotSuffixIndex, type SuffixState } from './browserMentionSuffixIndex'

const FIELD_SEP = '\u0000'
export const BROWSER_MENTION_LIMIT = 50
export const BROWSER_SWITCH_LIMIT = 4
export const TAB_SEARCH_BATCH_SIZE = 32
const GRAM_TWO_UNIT = 0x10000
const GRAM_THREE_HIGH_UNIT = 0x100000000
// Cold buckets stay bounded at 64 keys; hot buckets index remaining states in ordered suffix indexes.
const COLD_BUCKET_LIMIT = 64
const TAB_SEARCH_SLICE_MS = 3

type BrowserStatesMap = RightWorkspacePanelProps['browserStates']
type BrowserTabKey = keyof BrowserStatesMap
type SearchMode = 'mention' | 'switch'

interface BrowserStateTimeline {
  version: number
  keys: Set<string>
  subscribers: Record<SearchMode, Set<WeakRef<TimelineSyncedIndex>>>
}

const stateTimelines = new WeakMap<BrowserStatesMap, BrowserStateTimeline>()
const stateVersions = new WeakMap<BrowserStatesMap, number>()

export type TabSearchInput = { current: BrowserStatesMap }

interface SearchRevision {
  version: symbol
  except?: { key: string; version: symbol }
}

const searchRevisions = {
  mention: new WeakMap<BrowserStatesMap, SearchRevision>(),
  switch: new WeakMap<BrowserStatesMap, SearchRevision>(),
}

export function tabSearchVersion(states: BrowserStatesMap, mode: SearchMode, exclude?: string) {
  const revisions = searchRevisions[mode]
  let revision = revisions.get(states)
  if (!revision) {
    revision = { version: Symbol() }
    revisions.set(states, revision)
  }
  const { except, version } = revision
  return except && except.key === exclude ? except.version : version
}

function searchableTab(
  tab: RightWorkspaceBrowserState | undefined
): tab is RightWorkspaceBrowserState & { url: string } {
  return !!tab?.url && !tab.developmentPreview && tab.activity !== 'handoff'
}

function mentionableTab(
  tab: RightWorkspaceBrowserState | undefined
): tab is RightWorkspaceBrowserState & { url: string; nativeLabel: string; documentId: string } {
  return (
    searchableTab(tab) &&
    !tab.isLoading &&
    !!tab.nativeLabel &&
    !!tab.documentId &&
    tab.documentId.startsWith(tab.nativeLabel + '@')
  )
}

function sameSearchInput(
  before: RightWorkspaceBrowserState | undefined,
  after: RightWorkspaceBrowserState | undefined,
  mode: SearchMode
) {
  const eligible = mode === 'mention' ? mentionableTab : searchableTab
  const a = eligible(before) ? before : undefined
  const b = eligible(after) ? after : undefined
  if (a === b) return true
  if (
    a &&
    b &&
    a.url === b.url &&
    (a.customTitle || a.title) === (b.customTitle || b.title) &&
    (mode === 'switch' || (a.nativeLabel === b.nativeLabel && a.documentId === b.documentId))
  )
    return true
  // Do not reparse a long URL on unrelated updates.
  return mode === 'mention' && !(a && isMentionUrl(a.url)) && !(b && isMentionUrl(b.url))
}

/** Register the keys collected during workspace restoration without a second pass over the tabs. */
export function registerBrowserStates(states: BrowserStatesMap, keys: Set<string>) {
  const timeline: BrowserStateTimeline = {
    version: 0,
    keys,
    subscribers: { mention: new Set(), switch: new Set() },
  }
  stateTimelines.set(states, timeline)
  stateVersions.set(states, 0)
  return timeline
}

function ensureTimeline(states: BrowserStatesMap): {
  timeline: BrowserStateTimeline
  version: number
} {
  let timeline = stateTimelines.get(states)
  let version = stateVersions.get(states)
  if (!timeline || version === undefined) {
    timeline = registerBrowserStates(states, new Set(Object.keys(states)))
    version = 0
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
  const { timeline, version } = ensureTimeline(prev)
  if (version !== timeline.version) {
    registerBrowserStates(next, new Set(Object.keys(next)))
    return next
  }
  timeline.version += 1
  for (const key of keys) {
    if (Object.hasOwn(next, key)) timeline.keys.add(key)
    else timeline.keys.delete(key)
  }
  stateTimelines.set(next, timeline)
  stateVersions.set(next, timeline.version)
  // Reuse the source and skip queuing work for the next query on equivalent updates.
  for (const mode of ['mention', 'switch'] as const) {
    let revision = searchRevisions[mode].get(prev)
    const subscribers = timeline.subscribers[mode]
    for (const key of keys) {
      if (!revision && !subscribers.size) break
      const present = timeline.keys.has(key)
      const changed = !sameSearchInput(prev[key as BrowserTabKey], next[key as BrowserTabKey], mode)
      if (!changed && present) continue
      if (changed && revision) {
        // Only the most recently changed tab can have changed alone since a prior snapshot.
        // Keep its previous version for menus that exclude it, while still indexing the change.
        const except: SearchRevision['except'] =
          mode === 'switch' && present
            ? revision.except?.key === key
              ? revision.except
              : { key, version: revision.version }
            : undefined
        revision = { version: Symbol(), except }
      }
      for (const ref of subscribers) {
        const index = ref.deref()
        if (index) index.recordChange(key, present, timeline.version)
        else subscribers.delete(ref)
      }
    }
    if (revision) searchRevisions[mode].set(next, revision)
  }
  return next
}

function sanitizeSegment(value: string): string {
  return value.replaceAll(FIELD_SEP, ' ')
}

function normalizeIndexedTerm(value: string): string {
  return sanitizeSegment(value).toLocaleLowerCase()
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

// A bucket already owns the first occurrence. Count only additional fields for this tab.
// Hot suffixes own their text states independently, so only their cold keys need counts.
type SharedGrams = Map<number | string, number>

function retainSharedGram<K extends string>(
  bucket: FourGramBuckets<K> | undefined,
  key: K,
  gram: string | number,
  shared: SharedGrams
) {
  const keys = bucket && isHotFourGram(bucket) ? bucket.cold : bucket
  if (keys instanceof Set ? !keys.has(key) : keys !== key) return false
  shared.set(gram, (shared.get(gram) ?? 0) + 1)
  return true
}

function releaseSharedGram(shared: SharedGrams, gram: number | string) {
  const count = shared.get(gram)
  if (!count) return false
  if (count === 1) shared.delete(gram)
  else shared.set(gram, count - 1)
  return true
}

function addToBucket<K extends string>(
  bucket: ShortBuckets<K> | undefined,
  key: K
): ShortBuckets<K> {
  if (bucket === undefined) return key
  if (typeof bucket === 'string') return new Set([bucket, key])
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

export type TabSignature = string | readonly string[]

export function sameTabSignature(previous: TabSignature | undefined, next: TabSignature) {
  return (
    previous === next ||
    (Array.isArray(previous) &&
      Array.isArray(next) &&
      previous.length === next.length &&
      previous.every((value, i) => value === next[i]))
  )
}

interface IndexedEntry<K extends string, T> {
  signature?: TabSignature
  item: T
  fields: Array<{ raw: string; state: HotText<K> }>
  shared: SharedGrams
}

function gramTwo(first: number, second: number): number {
  return first * GRAM_TWO_UNIT + second
}

function gramThree(first: number, second: number, third: number): number {
  return first * GRAM_THREE_HIGH_UNIT + second * GRAM_TWO_UNIT + third
}

function collectGrams(text: string): { short: Set<number>; four: Set<string> } {
  const short = new Set<number>()
  const four = new Set<string>()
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
  private readonly records = new Map<K, IndexedEntry<K, T>>()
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

  upsert(key: K, signature: TabSignature, build: () => { item: T; terms: string[] }): boolean {
    if (sameTabSignature(this.records.get(key)?.signature, signature)) return false
    const { item, terms } = build()
    this.applyTerms(key, item, terms, signature)
    return true
  }

  /** An unchanged slot retains its text and gram memberships, even for unbounded URLs. */
  applyTerms(key: K, item: T, terms: Array<string | undefined>, signature?: TabSignature) {
    const previous = this.records.get(key)
    const shared = previous?.shared ?? new Map<number | string, number>()
    const fields = terms.map((raw, i) => {
      const field = previous?.fields[i]
      if (raw === undefined) {
        if (!field) throw new Error('Missing previous tab search term')
        return field
      }
      if (field?.raw === raw) return field
      return { raw, state: this.textState(raw) }
    })
    const before = new Set(previous?.fields.map(field => field.state))
    const after = new Set(fields.map(field => field.state))

    // Join before releasing old texts to keep shared grams and their key order intact.
    for (const state of after) {
      if (before.has(state)) continue
      const { short, four } = collectGrams(state.text)
      for (const gram of short) {
        const bucket = this.byShortGram.get(gram)
        if (!retainSharedGram(bucket, key, gram, shared))
          this.byShortGram.set(gram, addToBucket(bucket, key))
      }
      for (const gram of four) this.addFourGram(key, gram, shared)
      state.keys.add(key)
      this.indexHotTextState(state)
    }
    for (const state of before) {
      if (!after.has(state)) this.releaseTextStateKey(state, key, shared)
    }
    this.records.set(key, { signature, item, fields, shared })
    this.updates++
  }

  private textState(raw: string): HotText<K> {
    const text = normalizeIndexedTerm(raw)
    let state = this.textStates.get(text)
    if (!state) {
      state = { id: this.nextTextId++, text, keys: new Set(), hotBuckets: new Map() }
      this.textStates.set(text, state)
    }
    return state
  }

  remove(key: K): boolean {
    const existing = this.records.get(key)
    if (!existing) return false
    for (const { state } of existing.fields) this.releaseTextStateKey(state, key, existing.shared)
    this.records.delete(key)
    this.updates++
    return true
  }

  getItem(key: K): T | undefined {
    return this.records.get(key)?.item
  }

  private removeShortGram(key: K, gram: number): void {
    const bucket = this.byShortGram.get(gram)
    if (!bucket) return
    const next = removeFromBucket(bucket, key)
    if (next === undefined) this.byShortGram.delete(gram)
    else this.byShortGram.set(gram, next)
  }

  private releaseTextStateKey(state: HotText<K>, key: K, shared: SharedGrams): void {
    if (!state.keys.delete(key)) return
    const { short, four } = collectGrams(state.text)
    for (const gram of short) if (!releaseSharedGram(shared, gram)) this.removeShortGram(key, gram)
    for (const gram of four) if (!releaseSharedGram(shared, gram)) this.removeFourGram(key, gram)
    if (state.keys.size > 0) return
    this.textStates.delete(state.text)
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

  private addFourGram(key: K, gram: string, shared: SharedGrams): void {
    const bucket = this.byFourGram.get(gram)
    if (retainSharedGram(bucket, key, gram, shared) || (bucket && isHotFourGram(bucket))) return
    if (bucket instanceof Set && bucket.size >= COLD_BUCKET_LIMIT) {
      this.byFourGram.set(gram, { cold: bucket, suffixes: new HotSuffixIndex<K>() })
    } else {
      this.byFourGram.set(gram, addToBucket(bucket, key))
    }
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
        if (entry && (exact || entry.fields.some(field => field.state.text.includes(needle)))) {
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
      if (
        entry &&
        (needle.length === 4 || entry.fields.some(field => field.state.text.includes(needle)))
      ) {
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

function isMentionUrl(url: string) {
  return /^https?:\/\//i.test(url) && URL.canParse(url)
}

function parseMentionUrl(url: string) {
  if (!isMentionUrl(url)) return null
  const parsed = new URL(url)
  return {
    url,
    host: sanitizeSegment(parsed.host),
    searchableUrl: sanitizeSegment(parsed.origin + parsed.pathname + parsed.search + parsed.hash),
  }
}

type MentionUrl = ReturnType<typeof parseMentionUrl>

function buildMentionEntry(
  tab: RightWorkspaceBrowserState | undefined,
  category: string,
  previous?: MentionUrl
): {
  address: MentionUrl
  signature: TabSignature
  build: () => { item: ComposerExternalMentionCandidate; terms: string[] }
} | null {
  if (!mentionableTab(tab)) return null
  const address = previous?.url === tab.url ? previous : parseMentionUrl(tab.url)
  if (!address) return null
  const { host, searchableUrl } = address
  const fullTitle = sanitizeSegment(tab.customTitle || tab.title || host)
    .replace(/[[\]\\\r\n]/g, ' ')
    .trim()
  const title = fullTitle.slice(0, 120) || host
  const id = sanitizeSegment(tab.nativeLabel)
  const documentId = sanitizeSegment(tab.documentId)
  return {
    address,
    signature: [id, documentId, fullTitle, host, category, searchableUrl],
    build: () => {
      const href =
        'wework-browser://tab?tabId=' +
        encodeURIComponent(id) +
        '&documentId=' +
        encodeURIComponent(documentId).replace('%40', '@')
      return {
        terms: [fullTitle, category, host, searchableUrl, 'browser'],
        item: {
          type: 'browser',
          id,
          title,
          metaLabel: category + ' · ' + host,
          reference: '[@' + title + '](' + href + ')',
          testId: 'browser-mention-' + id,
        },
      }
    },
  }
}

function nextSlice(resume: () => void) {
  const timer = setTimeout(resume, 0)
  return () => clearTimeout(timer)
}

export interface TabSearchList<T> {
  sync(batchSize: number): boolean
  search(): T[]
}

/** Stop at the first page of eligible tabs, without populating the text index. */
export function createBrowserMentionList(
  input: TabSearchInput,
  category: string
): TabSearchList<ComposerExternalMentionCandidate> {
  let items: ComposerExternalMentionCandidate[] = []
  let keys: Iterator<string> | undefined
  return {
    sync(batchSize: number) {
      const states = input.current
      const { timeline, version } = ensureTimeline(states)
      if (version !== timeline.version) {
        items = []
        return true
      }
      keys ??= timeline.keys.values()
      const deadline = performance.now() + TAB_SEARCH_SLICE_MS
      while (items.length < BROWSER_MENTION_LIMIT) {
        const next = keys.next()
        if (next.done) return true
        const entry = buildMentionEntry(states[next.value as BrowserTabKey], category)
        if (entry) items.push(entry.build().item)
        if (--batchSize === 0 || performance.now() >= deadline) break
      }
      return items.length === BROWSER_MENTION_LIMIT
    },
    search: () => items,
  }
}

/** Yield between batches and publish only a complete set of results for the latest query. */
export function createTabSearchSource<T>(
  sync: (batchSize: number, query: string) => boolean,
  search: (query: string) => T[],
  whenReady: (resume: () => void) => () => void = nextSlice,
  list?: TabSearchList<T>
) {
  const indexed = { sync, search, whenReady }
  const unfiltered = list && { ...list, whenReady: nextSlice }
  let active = indexed
  const listeners = new Set<() => void>()
  let pending: string | undefined
  let cancel: (() => void) | undefined
  const cancelPending = () => {
    pending = undefined
    cancel?.()
    cancel = undefined
  }
  const schedule = () => {
    if (pending === undefined || !listeners.size || cancel) return
    cancel = active.whenReady(() => {
      cancel = undefined
      if (pending === undefined) return
      if (!active.sync(TAB_SEARCH_BATCH_SIZE, pending)) {
        schedule()
        return
      }
      pending = undefined
      snapshot = query => run(query)
      for (const listener of listeners) listener()
    })
  }
  const run = (query: string) => {
    const target = unfiltered && !query.trim() ? unfiltered : indexed
    if (active !== target) {
      cancelPending()
      active = target
    }
    if (listeners.size && pending === undefined && active.sync(TAB_SEARCH_BATCH_SIZE, query))
      return active.search(query)
    pending = query
    schedule()
    return []
  }
  let snapshot = run
  return {
    getSnapshot: () => snapshot,
    cancel: cancelPending,
    subscribe(listener: () => void) {
      listeners.add(listener)
      schedule()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          cancel?.()
          cancel = undefined
        }
      }
    },
  }
}

function* rebuildKeys(keys: Set<string>, knownKeys: Iterable<string>) {
  for (const key of knownKeys) yield keys.has(key) ? undefined : key
  yield* keys
}

export interface TabSearchMaintenance {
  pruneClosed(states: BrowserStatesMap, limit: number): 'reset' | 'more' | 'done'
}

class TimelineSyncedIndex {
  private timeline: BrowserStateTimeline | undefined
  private lastVersion = -1
  private readonly pendingKeys = new Map<string, number>()
  private readonly closedKeys = new Set<string>()
  private readonly subscriber = new WeakRef(this)
  private readonly known: ReadonlyMap<string, unknown>
  private readonly mode: SearchMode
  private compactedBefore = -1
  private fullSyncs = 0
  private category: string | undefined
  private initial: Iterator<string | undefined> | undefined
  private changes: Iterator<[string, number]> | undefined

  constructor(known: ReadonlyMap<string, unknown>, mode: SearchMode) {
    this.known = known
    this.mode = mode
  }

  recordChange(key: string, present: boolean, version: number) {
    // A tab opened and closed between searches must not stay queued indefinitely.
    if (!present && !this.known.has(key)) {
      if (this.pendingKeys.delete(key)) this.compactedBefore = version
    } else {
      this.pendingKeys.set(key, version)
      if (present) this.closedKeys.delete(key)
      else this.closedKeys.add(key)
    }
  }

  // Only prune a committed current snapshot. Leave opens and renames lazy until a search.
  pruneClosed(states: BrowserStatesMap, limit: number, remove: (key: string) => void) {
    const timeline = stateTimelines.get(states)
    if (!timeline || timeline !== this.timeline) return 'reset'
    if (stateVersions.get(states) !== timeline.version) return 'done'
    if (!timeline.keys.size || !timeline.subscribers[this.mode].has(this.subscriber)) return 'reset'
    if (this.closedKeys.size && this.closedKeys.size === this.known.size) return 'reset'
    for (const key of this.closedKeys) {
      if (limit-- === 0) return 'more'
      this.closedKeys.delete(key)
      this.pendingKeys.delete(key)
      remove(key)
    }
    return 'done'
  }

  get fullSyncCount(): number {
    return this.fullSyncs
  }

  get ready(): boolean {
    return !this.initial && !this.changes
  }

  sync(
    states: BrowserStatesMap,
    category: string | undefined,
    onKey: (key: string, tab: RightWorkspaceBrowserState | undefined) => void,
    batchSize = Infinity
  ): boolean {
    const { timeline, version } = ensureTimeline(states)
    if (timeline === this.timeline && version < this.lastVersion) return true
    if (
      timeline !== this.timeline ||
      category !== this.category ||
      (version !== this.lastVersion && !timeline.subscribers[this.mode].has(this.subscriber)) ||
      version < this.compactedBefore
    ) {
      this.fullSyncs++
      this.timeline?.subscribers[this.mode].delete(this.subscriber)
      this.pendingKeys.clear()
      this.closedKeys.clear()
      this.compactedBefore = -1
      this.timeline = timeline
      this.category = category
      const current = version === timeline.version
      if (current) timeline.subscribers[this.mode].add(this.subscriber)
      this.initial = rebuildKeys(
        current ? timeline.keys : new Set(Object.keys(states)),
        this.known.keys()
      )
      this.changes = undefined
    } else if (version !== this.lastVersion) {
      this.changes = this.pendingKeys.entries()
    }
    this.lastVersion = version
    const deadline = batchSize === Infinity ? Infinity : performance.now() + TAB_SEARCH_SLICE_MS
    for (let processed = 0; this.initial || this.changes; processed++) {
      if (
        batchSize !== Infinity &&
        (processed >= batchSize || (processed > 0 && performance.now() >= deadline))
      )
        return false
      if (this.initial) {
        const next = this.initial.next()
        if (next.done) this.initial = undefined
        else if (next.value !== undefined) onKey(next.value, states[next.value as BrowserTabKey])
      } else if (this.changes) {
        const next = this.changes.next()
        if (next.done) this.changes = undefined
        else {
          const [key, changedAt] = next.value
          if (changedAt <= version) {
            this.pendingKeys.delete(key)
            this.closedKeys.delete(key)
          }
          onKey(key, states[key as BrowserTabKey])
        }
      }
    }
    return true
  }
}

export interface BrowserMentionIndex extends TabSearchMaintenance {
  readonly updateCount: number
  readonly fullSyncCount: number
  readonly lastSearchVisitedNodes: number
  sync(states: BrowserStatesMap, category: string, batchSize?: number): boolean
  search(query: string): ComposerExternalMentionCandidate[]
}

export type TabIndex<K extends string, T> = Pick<
  IncrementalTabIndex<K, T>,
  'upsert' | 'remove' | 'search' | 'updateCount' | 'lastSearchVisitedNodes'
>

/** Create a persistent incremental mention index with O(Δ) sync and exact high-frequency fallback search. */
export function createBrowserMentionIndex(
  limit = BROWSER_MENTION_LIMIT,
  index: TabIndex<string, ComposerExternalMentionCandidate> = new IncrementalTabIndex()
): BrowserMentionIndex {
  const lastRefs = new Map<
    string,
    { tab: RightWorkspaceBrowserState; category: string; address?: MentionUrl }
  >()
  const tracker = new TimelineSyncedIndex(lastRefs, 'mention')

  const syncKey = (key: string, tab: RightWorkspaceBrowserState | undefined, category: string) => {
    const previous = lastRefs.get(key)
    if (previous?.tab === tab && previous?.category === category) return
    const entry = buildMentionEntry(tab, category, previous?.address)
    if (!entry || !tab) {
      index.remove(key)
      lastRefs.delete(key)
      return
    }
    index.upsert(key, entry.signature, entry.build)
    lastRefs.set(key, { tab, category, address: entry.address })
  }

  const sync = (states: BrowserStatesMap, category: string, batchSize?: number) =>
    tracker.sync(states, category, (key, tab) => syncKey(key, tab, category), batchSize)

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
    pruneClosed: (states, limit) =>
      tracker.pruneClosed(states, limit, key => syncKey(key, undefined, '')),
    search: query => (tracker.ready ? index.search(query, limit) : []),
  }
}

export interface BrowserSwitchTabIndex<T extends string> extends TabSearchMaintenance {
  readonly updateCount: number
  readonly fullSyncCount: number
  readonly lastSearchVisitedNodes: number
  sync(states: BrowserStatesMap, batchSize?: number): boolean
  search(activeView: string, query: string): Array<{ id: T; title: string; url: string }>
}

/** Create a persistent incremental switch-tab index with O(Δ) sync and exact high-frequency fallback search. */
export function createBrowserSwitchTabIndex<T extends string>(
  isBrowserTab: (tab: T) => tab is T & BrowserTabKey,
  limit = BROWSER_SWITCH_LIMIT,
  index: TabIndex<T, { id: T; title: string; url: string }> = new IncrementalTabIndex()
): BrowserSwitchTabIndex<T> {
  const lastRefs = new Map<T, { tab: RightWorkspaceBrowserState; url: string }>()
  const tracker = new TimelineSyncedIndex(lastRefs, 'switch')

  const syncKey = (rawKey: string, state: RightWorkspaceBrowserState | undefined) => {
    const key = rawKey as T
    if (!isBrowserTab(key)) return
    const previous = lastRefs.get(key)
    if (previous?.tab === state) return
    if (!searchableTab(state)) {
      index.remove(key)
      lastRefs.delete(key)
      return
    }
    const url =
      previous?.url && previous.tab.url === state.url ? previous.url : sanitizeSegment(state.url)
    const label = state.customTitle || state.title
    const title = label && label !== state.url ? sanitizeSegment(label) : url
    index.upsert(key, [title, url], () => ({
      terms: [title === url ? '' : title, url],
      item: { id: key, title, url },
    }))
    lastRefs.set(key, { tab: state, url })
  }

  const sync = (states: BrowserStatesMap, batchSize?: number) =>
    tracker.sync(states, undefined, syncKey, batchSize)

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
    pruneClosed: (states, limit) =>
      tracker.pruneClosed(states, limit, key => syncKey(key, undefined)),
    search: (activeView, query) =>
      tracker.ready ? index.search(query, limit, key => key !== activeView) : [],
  }
}

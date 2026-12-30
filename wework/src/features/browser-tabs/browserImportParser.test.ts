import { File } from 'node:buffer'
import { MessageChannel } from 'node:worker_threads'
import { expect, test, vi } from 'vitest'
import type { RightWorkspacePanelProps } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'
import { parseImports } from './browserImportParser'
import { createMentionSearchClient, createSwitchSearchClient } from './browserTabSearchClient'
import type { TabSearchBatch } from './browserTabSearch.worker'
import {
  IncrementalTabIndex,
  TAB_SEARCH_BATCH_SIZE,
  createBrowserMentionIndex,
  createBrowserSwitchTabIndex,
  createTabSearchSource,
  recordBrowserStatesDelta,
} from './browserMentions'

test('parses inert bookmark exports and separates visits while ignoring unsafe links and malformed files', async () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<html><head><title>Fake profile</title><script>globalThis.importRan=true</script></head>
<body><DL><p>
  <DT><H3>Work</H3>
  <DL><p>
    <DT><H3>Birds &amp; animals</H3>
    <DL><p>
    <DT><A HREF="https://docs.example.test/field">Field &amp; stream</A>
    <DT><A HREF="https://docs.example.test/field">Duplicate title</A>
    <DT><A HREF="javascript:void(0)">Rejected</A>
    <DT><A HREF="https://sample:dummy@invalid.example/">No import</A>
    </DL><p>
  </DL><p>
</DL><p></body></html>`
  const json = JSON.stringify({
    'Browser History': [{ url: 'https://docs.test/', title: 'Visit', time_usec: 1710000000123456 }],
  })
  const files = [
    new File([html], 'Bookmarks.html'),
    new File([json], 'history.json'),
    new File(['{'], 'bad.json'),
  ]
  const { bookmarks, history } = await parseImports({
    files,
    kinds: ['bookmarks', 'history'],
    source: 'chrome',
  })
  expect(globalThis).not.toHaveProperty('importRan')
  expect(bookmarks).toMatchObject({ skipped: 2, invalidFiles: 1 })
  expect(bookmarks.rows).toHaveLength(2)
  expect(bookmarks.rows[0]).toEqual({
    title: 'Field & stream',
    url: 'https://docs.example.test/field',
    folder: 'Work / Birds & animals',
  })
  expect(history.rows).toEqual([
    { title: 'Visit', url: 'https://docs.test/', visitTimeMs: 1710000000123 },
  ])
})

test('tab index supports short and multi-character queries without full scans', () => {
  const index = new IncrementalTabIndex<string, string>()
  index.upsert('a', 'a', () => ({ item: 'a', terms: ['团队文档', 'docs.example'] }))
  index.upsert('b', 'b', () => ({ item: 'b', terms: ['AI Roadmap', 'ai.example'] }))
  index.upsert('c', 'c', () => ({ item: 'c', terms: ['Billing Console', 'billing.example'] }))
  expect(index.search('', 2)).toEqual(['a', 'b'])
  expect(index.search('文档')).toEqual(['a'])
  expect(index.search('ai')).toEqual(['b'])
  expect(index.search('road')).toEqual(['b'])
  expect(index.search('example', 2)).toEqual(['a', 'b'])
  expect(index.search('missing')).toEqual([])
  expect(index.search('bill')).toEqual(['c'])
  index.upsert('d', 'd', () => ({ item: 'd', terms: ['a😀b'] }))
  expect(index.search('😀')).toEqual(['d'])
  expect(index.search('😀b')).toEqual(['d'])

  const diffIndex = new IncrementalTabIndex<string, string>()
  diffIndex.upsert('a', '1', () => ({
    item: 'a',
    terms: ['Title Alpha', 'https://one.test/path'],
  }))
  diffIndex.upsert('a', '2', () => ({
    item: 'a',
    terms: ['Title Beta', 'https://one.test/path'],
  }))
  expect(diffIndex.search('alpha')).toEqual([])
  expect(diffIndex.search('beta')).toEqual(['a'])
  expect(diffIndex.search('one.test/path')).toEqual(['a'])
  diffIndex.upsert('a', '3', () => ({
    item: 'a',
    terms: ['Title Beta', 'https://two.test/next'],
  }))
  expect(diffIndex.search('one.test')).toEqual([])
  expect(diffIndex.search('two.test')).toEqual(['a'])
  expect(diffIndex.search('beta')).toEqual(['a'])

  const maxTermLength = 16_384
  const maxTerm = 'x'.repeat(maxTermLength)
  const maxIndex = new IncrementalTabIndex<string, string>()
  maxIndex.upsert('long', 'long', () => ({ item: 'long', terms: [maxTerm] }))
  expect(maxIndex.search(maxTerm)).toEqual(['long'])
  expect(maxIndex.search(maxTerm + 'y')).toEqual([])
})

type TabState = {
  nativeLabel: string
  documentId: string
  url: string
  title: string
  isLoading: boolean
  faviconUrl: string
}

test('mention and switch indexes apply tab deltas without rescanning existing tabs', () => {
  const many: Record<string, TabState> = {}
  const sharedPrefix = 'https://docs.example.test/org/team/workspace/section/'
  const longQuery = 'q'.repeat(140) + 'long-query-target' + 'r'.repeat(140)
  for (let i = 0; i < 200; i++) {
    const id = `browser-${i}`
    many[id] = {
      nativeLabel: id,
      documentId: `${id}@doc1`,
      url:
        i === 173
          ? `${sharedPrefix}${'segment/'.repeat(75)}middle-unique${'segment/'.repeat(35)}billing-unique?ticket=z987`
          : i === 174
            ? `${sharedPrefix}long-title-page?ticket=keep`
            : i === 175
              ? `https://long-query.test/${longQuery}`
              : `${sharedPrefix}tab-${i}/overview`,
      title:
        i === 174
          ? `${'title-prefix-'.repeat(45)}middle-title-token${' title-tail'.repeat(30)}`
          : `Tab ${i}`,
      isLoading: false,
      faviconUrl: '',
    }
  }
  const mentionIndex = createBrowserMentionIndex()
  mentionIndex.sync(many as never, 'Browser')
  expect(mentionIndex.search('tab 173')).toHaveLength(1)
  expect(mentionIndex.search('billing-unique?ticket=z987').map(item => item.id)).toEqual([
    'browser-173',
  ])
  expect(mentionIndex.search('middle-unique')[0]?.id).toBe('browser-173')
  expect(mentionIndex.search('middle-title-token')[0]?.id).toBe('browser-174')
  expect(mentionIndex.updateCount).toBe(200)
  expect(mentionIndex.fullSyncCount).toBe(1)
  expect(mentionIndex.search('tab 173')).toHaveLength(1)
  expect(mentionIndex.updateCount).toBe(200)
  expect(mentionIndex.fullSyncCount).toBe(1)

  // Unrelated field mutation (faviconUrl) produces 0 index updates and 0 full scans.
  let currentStates = recordBrowserStatesDelta(
    many as never,
    {
      ...many,
      'browser-5': { ...many['browser-5'], faviconUrl: 'https://tab5.example.test/x.ico' },
    } as never,
    ['browser-5']
  )
  mentionIndex.sync(currentStates, 'Browser')
  expect(mentionIndex.search('tab 173')).toHaveLength(1)
  expect(mentionIndex.updateCount).toBe(200)
  expect(mentionIndex.fullSyncCount).toBe(1)

  // 100 consecutive state updates (>32 hops) without intermediate searches must still sync incrementally with 0 full scans.
  for (let step = 0; step < 100; step++) {
    const prev = currentStates as Record<string, TabState>
    currentStates = recordBrowserStatesDelta(
      currentStates,
      {
        ...prev,
        'browser-5': { ...prev['browser-5'], title: `Renamed Delta ${step}` },
      } as never,
      ['browser-5']
    )
  }
  mentionIndex.sync(currentStates, 'Browser')
  expect(mentionIndex.search('renamed delta 99')).toHaveLength(1)
  expect(mentionIndex.updateCount).toBe(201)
  expect(mentionIndex.fullSyncCount).toBe(1)

  // Concurrent-render safety: reading an earlier snapshot (vN) after vN+1 exists must not drop vN+1's delta.
  const snapBefore = currentStates as Record<string, TabState>
  const snapV1 = recordBrowserStatesDelta(
    currentStates,
    {
      ...snapBefore,
      'browser-7': { ...snapBefore['browser-7'], title: 'Stage One Title' },
    } as never,
    ['browser-7']
  )
  const snapV2 = recordBrowserStatesDelta(
    snapV1,
    {
      ...(snapV1 as Record<string, TabState>),
      'browser-7': {
        ...(snapV1 as Record<string, TabState>)['browser-7'],
        title: 'Stage Two Title',
      },
      'browser-8': { ...(snapV1 as Record<string, TabState>)['browser-8'], title: 'Sibling Eight' },
    } as never,
    ['browser-7', 'browser-8']
  )
  mentionIndex.sync(snapV1, 'Browser')
  expect(mentionIndex.search('stage one')).toHaveLength(1)
  expect(mentionIndex.search('sibling eight')).toEqual([])
  mentionIndex.sync(snapV2, 'Browser')
  expect(mentionIndex.search('stage two')).toHaveLength(1)
  expect(mentionIndex.search('sibling eight')).toHaveLength(1)
  expect(mentionIndex.fullSyncCount).toBe(1)

  // Reading an older snapshot after a newer one must not roll the index back.
  mentionIndex.sync(snapV1, 'Browser')
  expect(mentionIndex.search('stage one')).toEqual([])
  expect(mentionIndex.search('stage two')).toHaveLength(1)
  expect(mentionIndex.search('sibling eight')).toHaveLength(1)
  expect(mentionIndex.fullSyncCount).toBe(1)

  // Long query on 200 tabs sharing a common URL prefix checks only rare candidate buckets,
  // and matches query params beyond 512 chars without truncation.
  const switchIndex = createBrowserSwitchTabIndex(
    (tab: string): tab is `browser-${number}` => tab.startsWith('browser-'),
    4
  )
  switchIndex.sync(snapV2)
  const longMatch = switchIndex.search('browser-0', 'billing-unique?ticket=z987')
  expect(longMatch).toHaveLength(1)
  expect(longMatch[0].id).toBe('browser-173')
  expect(switchIndex.lastSearchVisitedNodes).toBeLessThan(40)
  expect(switchIndex.search('browser-0', 'middle-unique')[0].id).toBe('browser-173')
  expect(switchIndex.search('browser-0', 'middle-title-token')[0].id).toBe('browser-174')
  expect(switchIndex.search('browser-0', longQuery)[0].id).toBe('browser-175')
  expect(switchIndex.updateCount).toBe(200)
  expect(switchIndex.fullSyncCount).toBe(1)

  // Switching activeView requires 0 index updates and excludes the newly active tab.
  expect(switchIndex.search('browser-173', 'billing-unique?ticket=z987')).toEqual([])
  expect(switchIndex.updateCount).toBe(200)

  // Closing a tab removes it immediately on the same sync call without a full scan.
  const afterCloseRecord = { ...(snapV2 as Record<string, TabState>) }
  delete afterCloseRecord['browser-173']
  const afterClose = recordBrowserStatesDelta(snapV2, afterCloseRecord as never, ['browser-173'])
  switchIndex.sync(afterClose)
  expect(switchIndex.search('browser-0', 'billing-unique')).toEqual([])
  expect(switchIndex.fullSyncCount).toBe(1)
  const renamedLongUrl = recordBrowserStatesDelta(
    afterClose,
    {
      ...afterClose,
      'browser-175': {
        ...(afterClose as Record<string, TabState>)['browser-175'],
        title: 'Renamed Long URL Tab',
      },
    } as never,
    ['browser-175']
  )
  switchIndex.sync(renamedLongUrl)
  expect(switchIndex.search('browser-0', longQuery)[0].id).toBe('browser-175')
  expect(switchIndex.search('browser-0', 'renamed long url')[0].id).toBe('browser-175')
})

test('short queries skip repeated matches in the active tab', () => {
  const adversarial = {
    'browser-active': {
      nativeLabel: 'browser-active',
      documentId: 'browser-active@doc1',
      url: `https://repeat.test/${'a'.repeat(2000)}`,
      title: 'Repeat Active',
      isLoading: false,
      faviconUrl: '',
    },
    'browser-other': {
      nativeLabel: 'browser-other',
      documentId: 'browser-other@doc1',
      url: 'https://other.test/alpha',
      title: 'Alpha Other',
      isLoading: false,
      faviconUrl: '',
    },
  }
  const boundedIndex = createBrowserSwitchTabIndex(
    (tab: string): tab is `browser-${string}` => tab.startsWith('browser-'),
    4
  )
  boundedIndex.sync(adversarial as never)
  expect(boundedIndex.search('browser-active', 'a').map(r => r.id)).toEqual(['browser-other'])
  expect(boundedIndex.lastSearchVisitedNodes).toBeLessThan(600)
})

test('rare suffixes narrow the search across tabs with long shared prefixes', () => {
  const sharedLongPrefix = 'https://prefix.test/' + 'same/'.repeat(120)
  const prefixTabs: Record<string, TabState> = {}
  for (let i = 0; i < 300; i++) {
    const id = `prefix-${i}`
    prefixTabs[id] = {
      nativeLabel: id,
      documentId: `${id}@doc1`,
      url: `${sharedLongPrefix}${'filler/'.repeat(20)}tab-${i}`,
      title: `Prefix Tab ${i}`,
      isLoading: false,
      faviconUrl: '',
    }
  }
  prefixTabs['prefix-last'] = {
    nativeLabel: 'prefix-last',
    documentId: 'prefix-last@doc1',
    url: `${sharedLongPrefix}${'filler/'.repeat(20)}unique-tail-9f3a`,
    title: 'Prefix Last',
    isLoading: false,
    faviconUrl: '',
  }
  const prefixIndex = createBrowserSwitchTabIndex(
    (tab: string): tab is `prefix-${string}` => tab.startsWith('prefix-'),
    4
  )
  prefixIndex.sync(prefixTabs as never)
  const longPrefixQuery = `${sharedLongPrefix}${'filler/'.repeat(20)}unique-tail-9f3a`
  expect(longPrefixQuery.length).toBeGreaterThan(512)
  expect(prefixIndex.search('prefix-0', longPrefixQuery).map(item => item.id)).toEqual([
    'prefix-last',
  ])
  expect(prefixIndex.lastSearchVisitedNodes).toBeLessThan(40)
})

test('frequent terms stay exact across cold and hot bucket updates', () => {
  const frequentTabs: Record<string, TabState> = {}
  for (let i = 0; i < 100; i++) {
    const id = `freq-${i}`
    frequentTabs[id] = {
      nativeLabel: id,
      documentId: `${id}@doc1`,
      url: `https://aaa.test/tab-${i}`,
      title: `Frequent Tab ${i}`,
      isLoading: false,
      faviconUrl: '',
    }
  }
  const frequentIndex = createBrowserSwitchTabIndex(
    (tab: string): tab is `freq-${string}` => tab.startsWith('freq-'),
    4
  )
  frequentIndex.sync(frequentTabs as never)
  expect(frequentIndex.search('freq-0', 'aaaa')).toEqual([])
  expect(frequentIndex.lastSearchVisitedNodes).toBeLessThan(40)
  const frequentUpdatedRecord = {
    ...frequentTabs,
    'freq-99': { ...frequentTabs['freq-99'], url: 'https://aaa.test/aaaa-target' },
  } as Record<string, TabState>
  const frequentUpdated = recordBrowserStatesDelta(
    frequentTabs as never,
    frequentUpdatedRecord as never,
    ['freq-99']
  )
  frequentIndex.sync(frequentUpdated)
  expect(frequentIndex.search('freq-0', 'aaaa').map(item => item.id)).toEqual(['freq-99'])

  // Cold-reservoir updates and hot-tree removals stay exact without rebuilding the bucket.
  const coldUpdatedRecord = {
    ...frequentUpdatedRecord,
    'freq-1': { ...frequentUpdatedRecord['freq-1']!, url: 'https://aaa.test/aaaa-cold' },
  }
  frequentIndex.sync(
    recordBrowserStatesDelta(frequentUpdatedRecord as never, coldUpdatedRecord as never, ['freq-1'])
  )
  expect(
    frequentIndex
      .search('freq-0', 'aaaa')
      .map(item => item.id)
      .sort()
  ).toEqual(['freq-1', 'freq-99'])
  const hotRemovedRecord = {
    ...coldUpdatedRecord,
    'freq-99': { ...coldUpdatedRecord['freq-99']!, url: 'https://aaa.test/tab-99' },
  }
  frequentIndex.sync(
    recordBrowserStatesDelta(coldUpdatedRecord as never, hotRemovedRecord as never, ['freq-99'])
  )
  expect(frequentIndex.search('freq-0', 'aaaa').map(item => item.id)).toEqual(['freq-1'])
  const coldRestoredRecord = {
    ...hotRemovedRecord,
    'freq-1': { ...hotRemovedRecord['freq-1']!, url: 'https://aaa.test/tab-1' },
  }
  frequentIndex.sync(
    recordBrowserStatesDelta(hotRemovedRecord as never, coldRestoredRecord as never, ['freq-1'])
  )
  expect(frequentIndex.search('freq-0', 'aaaa')).toEqual([])
})

test('shared repeated URLs bound the number of visited suffixes', () => {
  const repeatedUrl = 'a'.repeat(500)
  const hotTabs: Record<string, TabState> = {}
  for (let i = 0; i < 70; i++) {
    const id = `hot-${i}`
    hotTabs[id] = {
      nativeLabel: id,
      documentId: `${id}@doc1`,
      url: `https://repeat-hot.test/${repeatedUrl}`,
      title: `Hot Tab ${i}`,
      isLoading: false,
      faviconUrl: '',
    }
  }
  const hotIndex = createBrowserSwitchTabIndex(
    (tab: string): tab is `hot-${string}` => tab.startsWith('hot-'),
    4
  )
  hotIndex.sync(hotTabs as never)
  expect(hotIndex.search('hot-0', 'aaaa')).toHaveLength(4)
  expect(hotIndex.lastSearchVisitedNodes).toBeLessThan(10)
  expect(hotIndex.search('hot-0', repeatedUrl)).toHaveLength(4)
  expect(hotIndex.search('hot-0', repeatedUrl + 'x')).toEqual([])
  expect(hotIndex.lastSearchVisitedNodes).toBeLessThan(75)
})

test('shared tab URL states and large hot buckets stay exact without cold overflow', () => {
  const shared = new IncrementalTabIndex<string, string>()
  shared.upsert('one', '1', () => ({
    item: 'one',
    terms: ['First', 'https://shared.test/path?q=1'],
  }))
  shared.upsert('two', '2', () => ({
    item: 'two',
    terms: ['Second', 'https://shared.test/path?q=1'],
  }))
  expect(shared.search('shared.test/path')).toEqual(['one', 'two'])
  shared.upsert('one', '1b', () => ({
    item: 'one',
    terms: ['Renamed', 'https://other.test/x'],
  }))
  expect(shared.search('shared.test/path')).toEqual(['two'])
  expect(shared.search('renamed')).toEqual(['one'])
  shared.remove('two')
  expect(shared.search('shared.test/path')).toEqual([])

  const large = new IncrementalTabIndex<string, string>()
  for (let i = 0; i < 64; i++) {
    large.upsert(`cold-${i}`, `c${i}`, () => ({
      item: `cold-${i}`,
      terms: ['https://site.test/commX'],
    }))
  }
  for (let i = 0; i < 4_200; i++) {
    large.upsert(`hot-${i}`, `h${i}`, () => ({
      item: `hot-${i}`,
      terms: [`https://site.test/common-${i}`],
    }))
  }
  const hits = large.search('common', 4)
  expect(hits).toHaveLength(4)
  expect(hits.every(item => item.startsWith('hot-'))).toBe(true)
  expect(large.lastSearchVisitedNodes).toBeLessThan(100)

  // Distinct long repeated suffixes share bounded prefix keys instead of per-offset suffix nodes.
  const repeatedDistinct = new IncrementalTabIndex<string, string>()
  for (let i = 0; i < 300; i++) {
    repeatedDistinct.upsert(`repeat-${i}`, `r${i}`, () => ({
      item: `repeat-${i}`,
      terms: [`https://repeat.test/${i}/${'a'.repeat(500)}`],
    }))
  }
  expect(repeatedDistinct.search('aaaa', 4)).toHaveLength(4)
  expect(repeatedDistinct.search('a'.repeat(500), 4)).toHaveLength(4)
  expect(repeatedDistinct.search('a'.repeat(600), 4)).toEqual([])
  expect(repeatedDistinct.lastSearchVisitedNodes).toBeLessThan(100)

  // Long queries over many states sharing the first 16 chars are resolved by full suffix order.
  const sharedPrefix = new IncrementalTabIndex<string, string>()
  for (let i = 0; i < 64; i++) {
    sharedPrefix.upsert(`cold-${i}`, `c${i}`, () => ({
      item: `cold-${i}`,
      terms: [`https://cold.test/${i}`],
    }))
  }
  const prefix = 'P'.repeat(16)
  for (let i = 0; i < 1_000; i++) {
    sharedPrefix.upsert(`shared-${i}`, `s${i}`, () => ({
      item: `shared-${i}`,
      terms: [`${prefix}x${i}PPPa-PPab-Pabc-abcd-Y${i}`],
    }))
  }
  expect(sharedPrefix.search(`${prefix}abcd`, 4)).toEqual([])
  expect(sharedPrefix.lastSearchVisitedNodes).toBeLessThan(100)
  expect(sharedPrefix.search(`${prefix}x500PPPa-PPab-Pabc-abcd`, 4)).toEqual(['shared-500'])

  // Repeated occurrences inside hot states report each tab once without walking every suffix.
  const repeatedHot = new IncrementalTabIndex<string, string>()
  for (let i = 0; i < 64; i++) {
    repeatedHot.upsert(`cold-${i}`, `c${i}`, () => ({
      item: `cold-${i}`,
      terms: [`aaaa-cold-${i}`],
    }))
  }
  for (let i = 0; i < 5; i++) {
    repeatedHot.upsert(`hot-${i}`, `h${i}`, () => ({
      item: `hot-${i}`,
      terms: [`${'a'.repeat(2_000)}hot-${i}`],
    }))
  }
  expect(repeatedHot.search('a'.repeat(100), 50).sort()).toEqual([
    'hot-0',
    'hot-1',
    'hot-2',
    'hot-3',
    'hot-4',
  ])
  expect(repeatedHot.lastSearchVisitedNodes).toBeLessThan(200)
  expect(repeatedHot.search(`${'a'.repeat(1_990)}hot-3`, 50)).toEqual(['hot-3'])
  expect(repeatedHot.lastSearchVisitedNodes).toBeLessThan(200)
})

test('tab search yields during restoration and preserves the last shared prefix across renames', () => {
  type States = RightWorkspacePanelProps['browserStates']
  const rows: States = {}
  const last = 'browser:64'
  const longUrl = 'https://example.test/' + 'a'.repeat(16_384) + '/tail-marker'
  for (let i = 0; i <= 64; i++) {
    const key = `browser:${i}` as const
    rows[key] = {
      label: key,
      browserSessionId: String(i),
      nativeLabel: key,
      documentId: key + '@doc',
      title: 'Shared prefix ' + i,
      url: key === last ? longUrl : 'https://example.test/' + i,
      faviconUrl: null,
      isLoading: false,
      hasActiveDownload: false,
      openRequest: null,
    }
  }
  const states = recordBrowserStatesDelta({}, rows, Object.keys(rows))
  const mentions = createBrowserMentionIndex()
  const tabs = createBrowserSwitchTabIndex((tab: string): tab is `browser:${string}` =>
    tab.startsWith('browser:')
  )
  const source = (snapshot: States, category = 'Browser') =>
    createTabSearchSource(size => mentions.sync(snapshot, category, size), mentions.search)
  const initial = source(states)
  const suggestions = createTabSearchSource(
    size => tabs.sync(states, size),
    query => tabs.search('browser:0', query)
  )
  const published = vi.fn()
  vi.useFakeTimers()
  try {
    const stop = initial.subscribe(published)
    const stopSuggestions = suggestions.subscribe(published)
    expect(mentions.updateCount + tabs.updateCount).toBe(0)
    initial.getSnapshot()('shared')
    suggestions.getSnapshot()('shared')
    expect(mentions.updateCount).toBeLessThan(65)
    expect(tabs.updateCount).toBeLessThan(65)
    stop()
    const changed = recordBrowserStatesDelta(
      states,
      {
        ...states,
        'browser:1': {
          ...rows['browser:1']!,
          customTitle: 'Shared prefix updated while restoring',
        },
      },
      ['browser:1']
    )
    const resumed = source(changed)
    const stopResumed = resumed.subscribe(published)
    resumed.getSnapshot()('updated')
    vi.runAllTimers()
    expect(published).toHaveBeenCalledTimes(2)
    expect(resumed.getSnapshot()('updated')[0]?.id).toBe('browser:1')
    expect(
      suggestions
        .getSnapshot()('shared')
        .map(tab => tab.id)
    ).toEqual(['browser:1', 'browser:2', 'browser:3', 'browser:4'])
    stopSuggestions()
    stopResumed()
    expect(vi.getTimerCount()).toBe(0)
    // Status changes spanning multiple batches must not delay the next query or hide a pending rename.
    const keys = Object.keys(rows).slice(0, 64) as (keyof States)[]
    const downloading = { ...changed }
    for (const key of keys) downloading[key] = { ...changed[key]!, hasActiveDownload: true }
    const updated = recordBrowserStatesDelta(changed, downloading, keys)
    expect(mentions.sync(updated, 'Browser', TAB_SEARCH_BATCH_SIZE)).toBe(true)
    expect(tabs.sync(updated, TAB_SEARCH_BATCH_SIZE)).toBe(true)
    expect(tabs.search('browser:0', 'updated').map(tab => tab.id)).toEqual(['browser:1'])
    const remaining = recordBrowserStatesDelta(updated, { [last]: rows[last] }, keys)
    mentions.sync(remaining, 'Browser')
    tabs.sync(remaining)
    const renamed = recordBrowserStatesDelta(
      remaining,
      { [last]: { ...rows[last]!, customTitle: 'Shared prefix renamed' } },
      [last]
    )
    mentions.sync(renamed, 'Browser')
    tabs.sync(renamed)
    for (const query of ['shared', 'shared prefix renamed', 'tail-marker', longUrl]) {
      expect(mentions.search(query).map(item => item.id)).toEqual([last])
      expect(tabs.search('browser:0', query).map(item => item.id)).toEqual([last])
    }
    expect(mentions.search('shared prefix 64')).toEqual([])
    expect(tabs.search(last, 'shared')).toEqual([])
    expect(mentions.fullSyncCount).toBe(1)
    expect(tabs.fullSyncCount).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

test('bare @ lists eligible tabs in timeline order without reading beyond the first page', () => {
  const states: RightWorkspacePanelProps['browserStates'] = {}
  const tailUrl = vi.fn(() => 'https://example.test/tail')
  for (let i = 0; i <= 53; i++) {
    const key = `browser:${i}` as const
    states[key] = {
      label: key,
      browserSessionId: String(i),
      nativeLabel: key,
      documentId: i === 52 ? 'other@doc' : key + '@doc',
      title: 'Page ' + i,
      get url() {
        if (i === 0) return tailUrl()
        return i === 51 ? 'about:blank' : 'https://example.test/' + i
      },
      faviconUrl: null,
      isLoading: i === 53,
      hasActiveDownload: false,
      openRequest: null,
    }
  }
  recordBrowserStatesDelta({}, states, Object.keys(states).reverse())
  const postMessage = vi.fn<(batch: TabSearchBatch) => void>()
  const worker = { postMessage, terminate: vi.fn() } as unknown as Worker
  const start = vi.fn(() => worker)
  const client = createMentionSearchClient(start)
  const source = client(states, 'Browser')
  const published = vi.fn()
  const stop = source.subscribe(published)
  vi.useFakeTimers()
  try {
    const expected = Array.from({ length: 50 }, (_, i) => 'browser:' + (50 - i))
    const ids = () =>
      source
        .getSnapshot()('')
        .map(item => item.id)
    expect(ids()).toEqual([])
    // The next slice can finish before React binds the equivalent snapshot.
    const changed = recordBrowserStatesDelta(
      states,
      { ...states, 'browser:50': { ...states['browser:50']!, hasActiveDownload: true } },
      ['browser:50']
    )
    vi.runAllTimers()
    expect(
      client(changed, 'Browser')
        .getSnapshot()('')
        .map(item => item.id)
    ).toEqual(expected)
    expect(ids()).toEqual(expected)
    expect(start).not.toHaveBeenCalled()
    expect(tailUrl).not.toHaveBeenCalled()

    // Backspacing to @ must not wait for or resume an outstanding indexing batch.
    for (const cycle of [1, 2]) {
      expect(source.getSnapshot()('tail')).toEqual([])
      expect(start).toHaveBeenCalledOnce()
      expect(ids()).toEqual(expected)
      const [{ id }] = postMessage.mock.calls[cycle - 1]
      worker.onmessage!(new MessageEvent('message', { data: { id, keys: [], visited: 0 } }))
      expect(postMessage).toHaveBeenCalledTimes(cycle)
      expect(published).toHaveBeenCalledOnce()
    }
  } finally {
    stop()
    vi.useRealTimers()
  }
})

test('worker search coalesces typing and ignores superseded and cancelled replies', async () => {
  const key = 'browser:2'
  const url = 'https://example.test/' + 'a'.repeat(131_072) + '/target'
  const states = {
    [key]: {
      label: key,
      browserSessionId: '2',
      title: 'Page',
      url,
      faviconUrl: null,
      isLoading: false,
      hasActiveDownload: false,
      openRequest: null,
    },
  }
  const batches: TabSearchBatch[] = []
  const worker = {
    postMessage: (batch: TabSearchBatch) => batches.push(batch),
    terminate: vi.fn(),
  } as unknown as Worker
  const reply = (id: number, keys: string[]) =>
    worker.onmessage!(new MessageEvent('message', { data: { id, keys, visited: 1 } }))
  const client = createSwitchSearchClient(
    (tab: string): tab is `browser:${string}` => tab.startsWith('browser:'),
    () => worker
  )
  const select = vi.fn()
  const active = 'browser:1'
  const remaining = {
    [active]: {
      ...states[key],
      label: active,
      browserSessionId: '1',
      url: 'https://example.test/',
    },
  }
  const open = { ...states, ...remaining }
  const source = client(open, active, select)
  const published = vi.fn()
  const stop = source.subscribe(published)
  expect(batches).toHaveLength(0)
  for (const query of ['old', 't', 'tar', 'target']) expect(source.getSnapshot()(query)).toEqual([])
  expect(batches).toHaveLength(1)
  expect(batches[0].updates[0][1]).toContain(url)
  reply(batches[0].id, [])
  expect(batches[1]).toMatchObject({ query: 'target', updates: [] })
  reply(batches[0].id, [key])
  expect(published).not.toHaveBeenCalled()
  reply(batches[1].id, [key])
  expect(published).toHaveBeenCalledOnce()
  const [hit] = source.getSnapshot()('target')
  expect(hit.url).toBe(url)
  hit.select()
  expect(select).toHaveBeenCalledWith(key)

  for (const query of ['dismiss', 'clear']) {
    source.getSnapshot()(query)
    source.cancel()
    const batch = batches.at(-1)!
    expect(batch.updates).toEqual([])
    reply(batch.id, [])
  }
  expect(published).toHaveBeenCalledOnce()
  const closed = client(recordBrowserStatesDelta(open, remaining, [key]), active, select)
  stop()
  const stopClosed = closed.subscribe(published)
  await Promise.resolve()
  expect(worker.terminate).not.toHaveBeenCalled()
  const removal = batches.at(-1)!
  expect(removal.query).toBeUndefined()
  expect(removal.updates).toEqual([[key, null]])
  closed.getSnapshot()('target')
  expect(batches.at(-1)).toBe(removal)
  reply(removal.id, [])
  const refreshed = batches.at(-1)!
  expect(refreshed).toMatchObject({ query: 'target', updates: [] })
  reply(refreshed.id, [])
  expect(closed.getSnapshot()('target')).toEqual([])
  stopClosed()
  let previous = remaining
  let lateReply = refreshed
  for (let cycle = 1; cycle <= 2; cycle++) {
    const empty = recordBrowserStatesDelta(previous, {}, [active])
    const dormant = client(empty, active, select)
    const stopDormant = dormant.subscribe(published)
    expect(worker.terminate).toHaveBeenCalledTimes(cycle)
    expect(dormant.getSnapshot()('target')).toEqual([])
    stopDormant()
    previous = recordBrowserStatesDelta(empty, { ...remaining }, [active])
    const reopened = client(previous, active, select)
    const stopReopened = reopened.subscribe(published)
    reopened.getSnapshot()('target')
    const pending = batches.at(-1)!
    expect(pending.updates[0][1]).toContain(remaining[active].url)
    reply(lateReply.id, [key])
    lateReply = pending
    expect(published).toHaveBeenCalledTimes(2)
    stopReopened()
  }
  await Promise.resolve()
  expect(worker.terminate).toHaveBeenCalledTimes(3)
})

test.each(['mention', 'switch'] as const)(
  '%s keeps results and in-flight requests across unrelated tab updates',
  async mode => {
    type States = RightWorkspacePanelProps['browserStates']
    const key = 'browser:2'
    const batches: TabSearchBatch[] = []
    const worker = {
      postMessage: (batch: TabSearchBatch) => batches.push(batch),
      terminate: vi.fn(),
    } as unknown as Worker
    const reply = (hit: string = key) =>
      worker.onmessage!(
        new MessageEvent('message', {
          data: { id: batches.at(-1)!.id, keys: [hit], visited: 1 },
        })
      )
    const mentions = createMentionSearchClient(() => worker)
    const tabs = createSwitchSearchClient(
      (id: string): id is `browser:${string}` => id.startsWith('browser:'),
      () => worker
    )
    const select = vi.fn()
    const bind = (states: States) =>
      mode === 'mention' ? mentions(states, 'Browser') : tabs(states, 'browser:1', select)
    let states: States = {
      [key]: {
        label: key,
        nativeLabel: key,
        documentId: key + '@original',
        browserSessionId: '2',
        title: 'Page',
        url: 'https://example.test/',
        faviconUrl: null,
        isLoading: false,
        hasActiveDownload: false,
        openRequest: null,
      },
    }
    const active = 'browser:1'
    if (mode === 'switch') states[active] = { ...states[key]!, label: active, title: 'Active' }
    const update = (change: Partial<NonNullable<States[typeof key]>>) => {
      states = recordBrowserStatesDelta(
        states,
        { ...states, [key]: { ...states[key]!, ...change } },
        [key]
      )
      return bind(states)
    }
    const first = bind(states)
    const published = vi.fn()
    let stop = first.subscribe(published)
    try {
      expect(first.getSnapshot()('page')).toEqual([])
      const pending = update({ hasActiveDownload: true })
      expect(pending.getSnapshot()('page')).toEqual([])
      stop()
      stop = pending.subscribe(published)
      reply()
      expect(batches).toHaveLength(1)
      expect(pending.getSnapshot()('page')).toMatchObject([{ title: 'Page' }])
      for (const pinned of [true, false, true, false]) {
        const current = update({ pinned, agentActive: pinned, faviconUrl: pinned ? 'icon' : null })
        // React reads the next snapshot before replacing its subscription.
        expect(current.getSnapshot()('page')).toMatchObject([{ title: 'Page' }])
        stop()
        stop = current.subscribe(published)
      }
      const background = 'browser:3'
      const row = {
        ...states[key]!,
        label: background,
        nativeLabel: background,
        documentId: background + '@doc',
      }
      for (const url of [null, mode === 'mention' ? 'file:///example.html' : null]) {
        const original = states
        for (const title of ['Background', 'Renamed']) {
          const next = { ...states, [background]: { ...row, title, url } }
          states = recordBrowserStatesDelta(states, next, [background])
          expect(bind(states).getSnapshot()('page')).toMatchObject([{ title: 'Page' }])
        }
        states = recordBrowserStatesDelta(states, { ...original }, [background])
        expect(bind(states).getSnapshot()('page')).toMatchObject([{ title: 'Page' }])
      }
      expect(batches).toHaveLength(1)
      if (mode === 'mention') {
        expect(pending.getSnapshot()('')).toMatchObject([{ title: 'Page' }])
      }
      const fresh = update({ documentId: key + '@next' })
      if (mode === 'mention') {
        expect(fresh.getSnapshot()('page')).toEqual([])
        stop()
        stop = fresh.subscribe(published)
        await Promise.resolve()
        reply()
        expect(fresh.getSnapshot()('page')).toMatchObject([
          { reference: expect.stringContaining('@next') },
        ])
        expect(update({ activity: 'handoff' }).getSnapshot()('page')).toEqual([])
      } else {
        expect(fresh.getSnapshot()('page')).toMatchObject([{ title: 'Page' }])
        for (const title of ['Active loading', 'Active ready']) {
          states = recordBrowserStatesDelta(
            states,
            { ...states, [active]: { ...states[active]!, title } },
            [active]
          )
          expect(bind(states).getSnapshot()('page')).toMatchObject([{ title: 'Page' }])
        }
        expect(batches).toHaveLength(1)
        const switched = tabs(states, key, select)
        expect(switched.getSnapshot()('active')).toEqual([])
        stop()
        stop = switched.subscribe(published)
        await Promise.resolve()
        expect(batches.at(-1)).toMatchObject({
          exclude: key,
          updates: [[active, ['Active ready', undefined]]],
        })
        reply(active)
        expect(switched.getSnapshot()('active')).toMatchObject([{ title: 'Active ready' }])
      }
    } finally {
      stop()
    }
  }
)

test('both tab menus send only changed terms and keep shared matches through the worker', async () => {
  type States = RightWorkspacePanelProps['browserStates']
  const key = 'browser:2'
  const url = 'https://example.test/' + 'segment/'.repeat(1024) + 'shared-tail'
  const row = {
    label: key,
    nativeLabel: key,
    documentId: key + '@doc',
    browserSessionId: '2',
    faviconUrl: null,
    isLoading: false,
    hasActiveDownload: false,
    openRequest: null,
  }
  const { port1, port2 } = new MessageChannel()
  const worker = Object.assign(port2, { terminate: vi.fn() }) as unknown as Worker
  const mentions = createMentionSearchClient(() => worker)
  const tabs = createSwitchSearchClient(
    (tab: string): tab is `browser:${string}` => tab.startsWith('browser:'),
    () => worker
  )
  // A time slice can end after the last update, leaving only the query in the final batch.
  const updates: TabSearchBatch['updates'] = []
  port1.on('message', (batch: TabSearchBatch) => updates.push(...batch.updates))
  vi.stubGlobal('self', port1)
  try {
    await import('./browserTabSearch.worker')
    for (const bind of [
      (states: States) => mentions(states, 'Browser'),
      (states: States) => tabs(states, 'browser:1', vi.fn()),
    ]) {
      let states: States = {}
      let stop: (() => void) | undefined
      const update = async (title: string | null, query: string, address = url) => {
        updates.length = 0
        states = recordBrowserStatesDelta(
          states,
          title === null ? {} : { [key]: { ...row, title, url: address } },
          [key]
        )
        const source = bind(states)
        const ready = Promise.withResolvers<void>()
        stop?.()
        expect(source.getSnapshot()(query)).toEqual([])
        stop = source.subscribe(ready.resolve)
        await ready.promise
        return source
          .getSnapshot()(query)
          .map(hit => hit.title)
      }

      expect(await update('Shared old', 'shared-tail')).toEqual(['Shared old'])
      expect(updates).toHaveLength(1)
      expect(updates[0][1]).toContain(url)
      for (const title of ['New title', 'Shared old', 'New title']) {
        expect(await update(title, 'shar')).toEqual([title])
        expect(updates).toHaveLength(1)
        expect(updates[0][1]?.filter(term => term !== undefined)).toEqual([title])
      }
      expect(await update('New title', 'shared old')).toEqual([])
      expect(updates).toEqual([])
      const next = 'https://example.test/new-path'
      expect(await update('New title', 'shared-tail', next)).toEqual([])
      expect(updates).toHaveLength(1)
      expect(updates[0][1]?.filter(term => term !== undefined)).toEqual([next])
      expect(await update('Final', 'new', next)).toEqual(['Final'])
      expect(await update(null, 'new')).toEqual([])
      stop?.()
    }
  } finally {
    vi.unstubAllGlobals()
    port1.close()
    port2.close()
  }
})

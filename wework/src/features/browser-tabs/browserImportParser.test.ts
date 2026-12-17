import { File } from 'node:buffer'
import { expect, test } from 'vitest'
import { parseImports } from './browserImportParser'
import {
  IncrementalTabIndex,
  createBrowserMentionIndex,
  createBrowserSwitchTabIndex,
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

  // Incremental tab index updates only changed tabs in O(Δ) across >32 consecutive updates with zero fallback full scans.
  type TabState = {
    nativeLabel: string
    documentId: string
    url: string
    title: string
    isLoading: boolean
    faviconUrl: string
  }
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

  // Long query on 200 tabs sharing a common URL prefix visits O(log N) AVL nodes instead of scanning all 200 tabs,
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

  // A 2,000-char repeated URL stays strictly bounded in per-tab suffix count.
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

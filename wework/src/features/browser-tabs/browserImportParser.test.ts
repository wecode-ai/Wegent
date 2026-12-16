import { File } from 'node:buffer'
import { expect, test } from 'vitest'
import { parseImports } from './browserImportParser'
import {
  browserMentionTabsKey,
  browserTabMentionsFromKey,
  createBrowserMentionIndex,
  createBrowserSwitchTabIndex,
  recordBrowserStatesDelta,
  tabSearch,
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

test('tabSearch indexes short and multi-character queries without full scans', () => {
  const search = tabSearch(
    () => [
      { item: 'a', terms: ['团队文档', 'docs.example'] },
      { item: 'b', terms: ['AI Roadmap', 'ai.example'] },
      { item: 'c', terms: ['Billing Console', 'billing.example'] },
    ],
    2
  )
  expect(search('')).toEqual(['a', 'b'])
  expect(search('文档')).toEqual(['a'])
  expect(search('ai')).toEqual(['b'])
  expect(search('road')).toEqual(['b'])
  expect(search('example')).toEqual(['a', 'b'])
  expect(search('missing')).toEqual([])
  expect(search('bill')).toEqual(['c'])

  // Unrelated browser state mutations (faviconUrl, media) must not change the mention key or rebuild the index.
  const base = {
    'browser-1': {
      nativeLabel: 'browser-1',
      documentId: 'browser-1@doc1',
      url: 'https://docs.example.test/guide',
      title: 'Docs Guide',
      isLoading: false,
      faviconUrl: 'https://docs.example.test/a.ico',
    },
  }
  const sameKey = browserMentionTabsKey({
    'browser-1': { ...base['browser-1'], faviconUrl: 'https://docs.example.test/b.ico' },
  })
  expect(sameKey).toBe(browserMentionTabsKey(base))
  const updatedKey = browserMentionTabsKey({
    'browser-1': { ...base['browser-1'], documentId: 'browser-1@doc2', title: 'Updated Guide' },
  })
  expect(updatedKey).not.toBe(sameKey)
  expect(browserTabMentionsFromKey(updatedKey, 'Browser')('updated')).toHaveLength(1)

  // Incremental tab index updates only changed tabs in O(Δ) without rebuilding unchanged entries.
  const many: Record<string, (typeof base)['browser-1']> = {}
  const openTabs: string[] = []
  for (let i = 0; i < 40; i++) {
    const id = `browser-${i}`
    openTabs.push(id)
    many[id] = {
      nativeLabel: id,
      documentId: `${id}@doc1`,
      url: `https://tab${i}.example.test/page`,
      title: `Tab ${i}`,
      isLoading: false,
      faviconUrl: '',
    }
  }
  const mentionIndex = createBrowserMentionIndex()
  expect(mentionIndex.search(many as never, 'Browser', 'tab 5')).toHaveLength(1)
  expect(mentionIndex.updateCount).toBe(40)
  // Unrelated field mutation (faviconUrl) produces 0 index updates.
  const sameContent = recordBrowserStatesDelta(
    many as never,
    {
      ...many,
      'browser-5': { ...many['browser-5'], faviconUrl: 'https://tab5.example.test/x.ico' },
    } as never,
    ['browser-5']
  )
  expect(mentionIndex.search(sameContent, 'Browser', 'tab 5')).toHaveLength(1)
  expect(mentionIndex.updateCount).toBe(40)
  // Mutating 1 tab title updates ONLY that 1 entry (updateCount +1, not +40).
  const oneChanged = recordBrowserStatesDelta(
    sameContent,
    { ...sameContent, 'browser-5': { ...many['browser-5'], title: 'Renamed Delta Tab' } } as never,
    ['browser-5']
  )
  expect(mentionIndex.search(oneChanged, 'Browser', 'renamed delta')).toHaveLength(1)
  expect(mentionIndex.updateCount).toBe(41)

  const switchIndex = createBrowserSwitchTabIndex(
    (tab: string): tab is `browser-${number}` => tab.startsWith('browser-'),
    4
  )
  expect(switchIndex.search(openTabs, 'browser-0', oneChanged, 'renamed delta')).toHaveLength(1)
  expect(switchIndex.updateCount).toBe(40)
  // Switching activeView requires 0 index rebuilds and excludes the newly active tab in O(1).
  expect(switchIndex.search(openTabs, 'browser-5', oneChanged, 'renamed delta')).toEqual([])
  expect(switchIndex.updateCount).toBe(40)
})

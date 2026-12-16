import { File } from 'node:buffer'
import { expect, test } from 'vitest'
import { parseImports } from './browserImportParser'
import { browserMentionTabsKey, browserTabMentionsFromKey, tabSearch } from './browserMentions'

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
})

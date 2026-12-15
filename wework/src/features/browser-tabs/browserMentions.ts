import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type { RightWorkspacePanelProps } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

/** Build the list only on the first query. Reuse normalized labels as the query narrows. */
export function tabSearch<T>(load: () => Array<{ item: T; terms: string[] }>, limit = Infinity) {
  let index: Array<{ item: T; search: string }> | undefined
  let previous: { query: string; hits: Array<{ item: T; search: string }> } | undefined
  return (query: string) => {
    index ??= load().map(({ item, terms }) => ({
      item,
      search: terms.join('\u0000').toLocaleLowerCase(),
    }))
    const needle = query.trim().toLocaleLowerCase()
    const narrow = previous && needle.startsWith(previous.query) && previous.hits.length < limit
    const pool = narrow && previous ? previous.hits : index
    const hits = []
    for (const candidate of pool) {
      if (!candidate.search.includes(needle)) continue
      hits.push(candidate)
      if (hits.length === limit) break
    }
    previous = { query: needle, hits }
    return hits.map(hit => hit.item)
  }
}

export function browserTabMentions(
  states: RightWorkspacePanelProps['browserStates'],
  category: string
) {
  return tabSearch<ComposerExternalMentionCandidate>(() => {
    const items: Array<{ item: ComposerExternalMentionCandidate; terms: string[] }> = []
    for (const tab of Object.values(states)) {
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
      )
        continue
      const host = new URL(tab.url).host
      const title =
        (tab.customTitle || tab.title || host)
          .replace(/[[\]\\\r\n]/g, ' ')
          .trim()
          .slice(0, 120) || host
      const id = tab.nativeLabel
      const href =
        'wework-browser://tab?tabId=' +
        encodeURIComponent(id) +
        '&documentId=' +
        encodeURIComponent(tab.documentId).replace('%40', '@')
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
  })
}

import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type { RightWorkspacePanelProps } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

/** Build an inverted gram index lazily on first query for sublinear tab lookup. */
export function tabSearch<T>(load: () => Array<{ item: T; terms: string[] }>, limit = Infinity) {
  let entries: Array<{ item: T; search: string }> | undefined
  let byGram: Map<string, number[]> | undefined
  const ensureIndex = () => {
    if (entries && byGram) return { entries, byGram }
    entries = load().map(({ item, terms }) => ({
      item,
      search: terms.join('\u0000').toLocaleLowerCase(),
    }))
    byGram = new Map<string, number[]>()
    for (let idx = 0; idx < entries.length; idx++) {
      const seen = new Set<string>()
      const chars = [...entries[idx].search]
      for (let i = 0; i < chars.length; i++) {
        const uni = chars[i]
        if (!seen.has(uni)) {
          seen.add(uni)
          let list = byGram.get(uni)
          if (!list) {
            list = []
            byGram.set(uni, list)
          }
          list.push(idx)
        }
        if (i + 1 < chars.length) {
          const bi = uni + chars[i + 1]
          if (!seen.has(bi)) {
            seen.add(bi)
            let list = byGram.get(bi)
            if (!list) {
              list = []
              byGram.set(bi, list)
            }
            list.push(idx)
          }
        }
      }
    }
    return { entries, byGram }
  }
  return (query: string) => {
    const { entries: indexed, byGram: grams } = ensureIndex()
    const needle = query.trim().toLocaleLowerCase()
    if (!needle) return indexed.slice(0, limit).map(entry => entry.item)
    const chars = [...needle]
    if (chars.length <= 2) {
      const ids = grams.get(needle)
      if (!ids) return []
      const hits: T[] = []
      for (let i = 0; i < ids.length && hits.length < limit; i++) {
        hits.push(indexed[ids[i]].item)
      }
      return hits
    }
    let best: number[] | undefined
    for (let i = 0; i + 1 < chars.length; i++) {
      const list = grams.get(chars[i] + chars[i + 1])
      if (!list) return []
      if (!best || list.length < best.length) best = list
    }
    if (!best) return []
    const hits: T[] = []
    for (let i = 0; i < best.length && hits.length < limit; i++) {
      const entry = indexed[best[i]]
      if (entry.search.includes(needle)) hits.push(entry.item)
    }
    return hits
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

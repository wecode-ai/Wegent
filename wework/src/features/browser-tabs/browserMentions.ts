import type { ComposerExternalMentionCandidate } from '@/components/chat/composer/composerTextareaTypes'
import type { RightWorkspacePanelProps } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

const FIELD_SEP = '\u0000'
const RECORD_SEP = '\u0001'
const BROWSER_MENTION_LIMIT = 50

function sanitizeSegment(value: string): string {
  return value.replaceAll(FIELD_SEP, ' ').replaceAll(RECORD_SEP, ' ')
}

function intersectSorted(left: number[], right: number[]): number[] {
  const result: number[] = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      result.push(left[i])
      i++
      j++
    } else if (left[i] < right[j]) {
      i++
    } else {
      j++
    }
  }
  return result
}

/** Build an inverted gram index lazily on first query for sublinear tab lookup. */
export function tabSearch<T>(load: () => Array<{ item: T; terms: string[] }>, limit = Infinity) {
  let entries: Array<{ item: T; search: string }> | undefined
  let byGram: Map<string, number[]> | undefined
  const ensureIndex = () => {
    if (entries && byGram) return { entries, byGram }
    entries = load().map(({ item, terms }) => ({
      item,
      search: terms.join(FIELD_SEP).toLocaleLowerCase(),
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
    const lists: number[][] = []
    const seenGrams = new Set<string>()
    for (let i = 0; i + 1 < chars.length; i++) {
      const gram = chars[i] + chars[i + 1]
      if (seenGrams.has(gram)) continue
      seenGrams.add(gram)
      const list = grams.get(gram)
      if (!list) return []
      lists.push(list)
    }
    if (!lists.length) return []
    lists.sort((left, right) => left.length - right.length)
    let candidates = lists[0]
    for (let i = 1; i < lists.length && candidates.length > 0; i++) {
      candidates = intersectSorted(candidates, lists[i])
    }
    const hits: T[] = []
    for (let i = 0; i < candidates.length && hits.length < limit; i++) {
      const entry = indexed[candidates[i]]
      if (entry.search.includes(needle)) hits.push(entry.item)
    }
    return hits
  }
}

export function browserMentionTabsKey(states: RightWorkspacePanelProps['browserStates']): string {
  const records: string[] = []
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
      sanitizeSegment(tab.customTitle || tab.title || host)
        .replace(/[[\]\\\r\n]/g, ' ')
        .trim()
        .slice(0, 120) || host
    records.push(
      [
        sanitizeSegment(tab.nativeLabel),
        sanitizeSegment(tab.documentId),
        title,
        sanitizeSegment(host),
      ].join(FIELD_SEP)
    )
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

export function browserTabMentions(
  states: RightWorkspacePanelProps['browserStates'],
  category: string
) {
  return browserTabMentionsFromKey(browserMentionTabsKey(states), category)
}

type BrowserTabKey = keyof RightWorkspacePanelProps['browserStates']

export function browserSwitchTabsKey<T extends string>(
  openTabs: readonly T[],
  activeView: T,
  states: RightWorkspacePanelProps['browserStates'],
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

import { IncrementalTabIndex } from './browserMentions'

export interface TabSearchBatch {
  id: number
  /** Null removes a tab. Undefined slots reuse the previous term at that position. */
  updates: Array<[string, Array<string | undefined> | null]>
  query?: string
  limit: number
  exclude?: string
}

export interface TabSearchResult {
  id: number
  keys: string[]
  visited: number
}

const index = new IncrementalTabIndex<string, string>()
self.onmessage = ({ data }: MessageEvent<TabSearchBatch>) => {
  for (const [key, terms] of data.updates) {
    if (terms === null) index.remove(key)
    else index.applyTerms(key, key, terms)
  }
  const keys =
    data.query === undefined
      ? []
      : index.search(data.query, data.limit, key => key !== data.exclude)
  self.postMessage({
    id: data.id,
    keys,
    visited: index.lastSearchVisitedNodes,
  } satisfies TabSearchResult)
}

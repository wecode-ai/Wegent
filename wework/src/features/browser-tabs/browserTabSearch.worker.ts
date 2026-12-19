import { IncrementalTabIndex } from './browserMentions'

export interface TabSearchBatch {
  id: number
  updates: Array<[string, string[] | null]>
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
let revision = 0
self.onmessage = ({ data }: MessageEvent<TabSearchBatch>) => {
  for (const [key, terms] of data.updates) {
    if (terms === null) index.remove(key)
    else index.upsert(key, String(++revision), () => ({ item: key, terms }))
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

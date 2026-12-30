import { useMemo } from 'react'
import {
  createAgentSearch,
  searchCandidates,
  useAgentSearch,
} from '../../../../packages/collaboration/src/platform/agentSearch'

// The shared index yields between frames and never starts until the user types.
export function useSearch<T>(
  items: Iterable<T> | undefined,
  query: string,
  fields: (item: T) => string[]
) {
  const text = query.trim().toLocaleLowerCase()
  const index = useMemo(() => createAgentSearch(items ?? [], fields), [items, fields])
  const snapshot = useAgentSearch(index, text)
  const hits = useMemo(() => {
    if (!text) return undefined
    if (!snapshot.data) return []
    const candidates = searchCandidates(snapshot.data, text)
    return text.length < 3
      ? candidates
      : candidates.filter(row => fields(row).join(' ').toLocaleLowerCase().includes(text))
  }, [snapshot.data, text, fields])
  return {
    hits,
    pending: !!text && !snapshot.settled,
    error: text ? snapshot.error : undefined,
    retry: index.reload,
  }
}

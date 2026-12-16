// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useSyncExternalStore } from 'react'

// Index only public text, keeping source order within each relevance tier.
async function searchIndex<T>(
  entries: readonly T[],
  fields: (item: T) => string[],
  signal: AbortSignal
) {
  let started = performance.now()
  const postings = new Map<string, T[]>()
  for (const item of entries) {
    if (performance.now() - started >= 4) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      signal.throwIfAborted()
      started = performance.now()
    }
    const text = fields(item).join(' ').toLocaleLowerCase()
    for (let i = 0; i < text.length; i++) {
      if (i && i % 256 === 0 && performance.now() - started >= 4) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        signal.throwIfAborted()
        started = performance.now()
      }
      for (const token of [text[i], text.slice(i, i + 2)]) {
        const items = postings.get(token)
        if (!items) postings.set(token, [item])
        else if (items.at(-1) !== item) items.push(item)
      }
    }
  }
  return postings
}

export function createAgentSearch<T>(entries: readonly T[], fields: (item: T) => string[]) {
  return createAsyncResource('market-search', signal => searchIndex(entries, fields, signal))
}

export function useAgentSearch<T>(search: ReturnType<typeof createAgentSearch<T>>, query: string) {
  return useSyncExternalStore(
    query.trim() ? search.subscribe : subscribeIdleResource,
    search.getSnapshot,
    search.getSnapshot
  )
}

export function searchCandidates<T>(index: Map<string, T[]>, query: string) {
  let candidates = index.get(query.slice(0, 2))
  for (let i = 1; candidates && i < query.length - 1; i++) {
    const next = index.get(query.slice(i, i + 2))
    if (!next || next.length < candidates.length) candidates = next
  }

  return candidates ?? []
}

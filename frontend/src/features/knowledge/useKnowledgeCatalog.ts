// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useRef, useState } from 'react'
import {
  getKnowledgeCatalogPage,
  type KnowledgeCatalogFilters,
  type KnowledgeCatalogPage,
} from '@/apis/knowledge'

interface CatalogState {
  key: string
  revision: number
  page: KnowledgeCatalogPage | null
  pending: boolean
  failed: boolean
}

export function useKnowledgeCatalog(
  filters: KnowledgeCatalogFilters,
  accountId: number | undefined,
  revision = 0
) {
  const { query: rawQuery, ...scopeFilters } = filters
  const query = rawQuery.trim()
  const params = JSON.stringify(scopeFilters)
  const key = JSON.stringify([accountId, params, query])
  const previousRequest = useRef<
    { accountId: number; params: string; query: string; revision: number } | undefined
  >(undefined)
  const [state, setState] = useState<CatalogState | null>(null)
  const [request, setRequest] = useState({ key, revision, offset: 0, attempt: 0 })
  const requestMatches = request.key === key && request.revision === revision
  if (!requestMatches) setRequest({ key, revision, offset: 0, attempt: 0 })
  const offset = requestMatches ? request.offset : 0
  const attempt = requestMatches ? request.attempt : 0

  useEffect(() => {
    const previous = previousRequest.current
    if (accountId === undefined) {
      previousRequest.current = undefined
      return
    }
    const debounceSearch =
      offset === 0 &&
      attempt === 0 &&
      previous?.accountId === accountId &&
      previous.params === params &&
      previous.revision === revision &&
      previous.query !== query
    previousRequest.current = { accountId, params, query, revision }
    const controller = new AbortController()
    setState(previous => ({
      key,
      revision,
      page: previous?.key === key ? previous.page : null,
      pending: true,
      failed: false,
    }))
    const fetchPage = () => {
      const requestFilters: KnowledgeCatalogFilters = { ...JSON.parse(params), query }
      getKnowledgeCatalogPage(requestFilters, offset, controller.signal)
        .then(page => {
          if (controller.signal.aborted) return
          setState(previous => {
            if (previous?.key !== key) return previous
            const items = offset > 0 ? [...(previous.page?.items ?? []), ...page.items] : page.items
            return {
              key,
              revision,
              page: {
                ...page,
                items: Array.from(new Map(items.map(row => [row.id, row])).values()),
              },
              pending: false,
              failed: false,
            }
          })
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setState(previous =>
            previous?.key === key ? { ...previous, pending: false, failed: true } : previous
          )
        })
    }
    const timer = debounceSearch ? setTimeout(fetchPage, 180) : undefined
    if (timer === undefined) fetchPage()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [accountId, attempt, key, offset, params, query, revision])

  const current = state?.key === key ? state : null
  const page = current?.page ?? null
  return {
    page,
    pending: accountId !== undefined && (current?.revision !== revision || current.pending),
    failed: current?.revision === revision && current.failed,
    retry: () => setRequest({ key, revision, offset, attempt: attempt + 1 }),
    loadMore: () => {
      if (page?.has_more && current?.revision === revision && !current.pending && !current.failed) {
        setRequest({ key, revision, offset: page.offset + page.returned_count, attempt: 0 })
      }
    },
  }
}

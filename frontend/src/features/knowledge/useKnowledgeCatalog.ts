// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useRef, useState } from 'react'
import {
  getKnowledgeCatalogPage,
  type KnowledgeCatalogFilters,
  type KnowledgeCatalogPage,
  type KnowledgeCatalogRow,
} from '@/apis/knowledge'

interface CatalogState {
  key: string
  revision: number
  page: KnowledgeCatalogPage | null
  pages: KnowledgeCatalogRow[][]
  pending: boolean
  failed: boolean
}

const EMPTY_PAGES: KnowledgeCatalogRow[][] = []

export function useKnowledgeCatalog(
  filters: KnowledgeCatalogFilters,
  accountId: number | undefined,
  revision = 0,
  scope?: string
) {
  const { query: rawQuery, ...scopeFilters } = filters
  const query = rawQuery.trim()
  const params = JSON.stringify(scopeFilters)
  const key = JSON.stringify([accountId, scope, params, query])
  const previousRequest = useRef<
    { accountId: number; params: string; query: string; revision: number } | undefined
  >(undefined)
  const [state, setState] = useState<CatalogState | null>(null)
  const seenIds = useRef(new Set<number>())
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
      pages: previous?.key === key ? previous.pages : [],
      pending: true,
      failed: false,
    }))
    const fetchPage = () => {
      const requestFilters: KnowledgeCatalogFilters = { ...JSON.parse(params), query }
      if (offset > 0) {
        requestFilters.include_counts = false
        requestFilters.include_code_availability = undefined
      }
      getKnowledgeCatalogPage(requestFilters, offset, controller.signal)
        .then(page => {
          if (controller.signal.aborted) return
          const append = offset > 0
          if (!append) seenIds.current = new Set()
          const items = page.items.filter(row => {
            if (seenIds.current.has(row.id)) return false
            seenIds.current.add(row.id)
            return true
          })
          setState(previous => {
            if (previous?.key !== key) return previous
            return {
              key,
              revision,
              page: {
                ...page,
                ...(append &&
                  previous.page && {
                    total: previous.page.total,
                    space_counts: previous.page.space_counts,
                    organization_count: previous.page.organization_count,
                    level_counts: previous.page.level_counts,
                    has_code_knowledge_bases: previous.page.has_code_knowledge_bases,
                  }),
              },
              pages: append ? [...previous.pages, items] : [items],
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
    pages: current?.pages ?? EMPTY_PAGES,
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

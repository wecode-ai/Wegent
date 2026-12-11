// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * useKnowledgeUrlSync - Hook for syncing knowledge page state with URL.
 *
 * Handles initial KB/group selection from URL params or virtual URL paths,
 * and provides helpers to update the URL when navigation changes.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useSearchParams, useRouter, usePathname } from 'next/navigation'
import {
  buildKbUrl,
  getCanonicalKbUrl,
  parseKbUrl,
  parseKnowledgeBaseId,
  resolveKbByVirtualPath,
} from '@/utils/knowledgeUrl'
import type { KnowledgeBase } from '@/types/knowledge'
import { toKnowledgeBase } from '../navigation'
import { useKnowledgeCatalog } from '../../useKnowledgeCatalog'

interface UseKnowledgeUrlSyncParams {
  scopeKey?: string
  catalogAccountId?: number
  catalogRevision?: number
  initialKbNamespace?: string
  initialKbName?: string
  organizationKnowledgeBases: KnowledgeBase[]
  hasLoadError?: boolean
  allKnowledgeBases: KnowledgeBase[]
  isGroupsLoading: boolean
  selectKb: (kb: KnowledgeBase, fromCatalog?: boolean) => void
  selectGroup: (groupId: string) => void
  selectGroups: () => void
  selectSourceView: (sourceViewId: string) => void
  clearSelection: () => void
}

export function useKnowledgeUrlSync({
  scopeKey,
  catalogAccountId,
  catalogRevision,
  initialKbNamespace,
  initialKbName,
  allKnowledgeBases,
  organizationKnowledgeBases,
  hasLoadError,
  isGroupsLoading,
  selectKb,
  selectGroup,
  selectGroups,
  selectSourceView,
  clearSelection,
}: UseKnowledgeUrlSyncParams) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [initialUrlSyncDone, setInitialUrlSyncDone] = useState(false)
  const lastSyncedUrlRef = useRef<string | null>(null)
  const requestedKbId = searchParams.get('kb')
  const routeKey = JSON.stringify([scopeKey, pathname, requestedKbId])
  const [lastResolved, setLastResolved] = useState<{
    routeKey: string
    id: number
    fromCatalog: boolean
  } | null>(null)
  const retainedKbId = lastResolved?.routeKey === routeKey ? lastResolved.id : undefined

  const parsedKbUrl = useMemo(() => (pathname ? parseKbUrl(pathname) : null), [pathname])
  const groupedResolution = useMemo(
    () =>
      parsedKbUrl
        ? resolveKbByVirtualPath({
            allKnowledgeBases,
            organizationKnowledgeBases,
            namespace: parsedKbUrl.namespace,
            name: parsedKbUrl.kbName,
            knowledgeBaseId: requestedKbId,
            isLoading: isGroupsLoading,
            hasError: hasLoadError,
          })
        : null,
    [
      parsedKbUrl,
      requestedKbId,
      allKnowledgeBases,
      organizationKnowledgeBases,
      isGroupsLoading,
      hasLoadError,
    ]
  )
  const catalogId = parseKnowledgeBaseId(requestedKbId)
  const lookupName = requestedKbId === null ? parsedKbUrl?.kbName : undefined
  const retainingGroupedDetail =
    retainedKbId !== undefined &&
    !lastResolved?.fromCatalog &&
    (groupedResolution?.status === 'loading' || groupedResolution?.status === 'error')
  const resolveViaCatalog =
    catalogAccountId !== undefined &&
    (catalogId !== null || lookupName !== undefined) &&
    !retainingGroupedDetail &&
    groupedResolution?.status !== 'resolved'
  const catalog = useKnowledgeCatalog(
    {
      query: '',
      exact_name: lookupName,
      limit: lookupName === undefined ? undefined : 2,
      category: 'all',
      include_code: true,
      include_counts: false,
      space_level: parsedKbUrl?.type === 'organization' ? 'organization' : undefined,
      space_namespace: parsedKbUrl?.namespace ?? undefined,
      candidate_ids: catalogId === null ? undefined : [catalogId],
    },
    resolveViaCatalog ? catalogAccountId : undefined,
    catalogRevision,
    scopeKey
  )
  const kbResolution = useMemo(() => {
    if (!resolveViaCatalog) return groupedResolution
    if (catalog.pending) return { status: 'loading' as const }
    if (catalog.failed) return { status: 'error' as const }
    const rows = catalog.page?.items ?? []
    if (lookupName !== undefined && rows.length > 1) return { status: 'ambiguous' as const }
    const row = lookupName === undefined ? rows.find(item => item.id === catalogId) : rows[0]
    return row
      ? { status: 'resolved' as const, knowledgeBase: toKnowledgeBase(row) }
      : { status: 'not-found' as const }
  }, [
    catalog.failed,
    catalog.page,
    catalog.pending,
    catalogId,
    lookupName,
    groupedResolution,
    resolveViaCatalog,
  ])

  useEffect(() => {
    if (kbResolution?.status !== 'resolved' || !parsedKbUrl) return
    const canonicalUrl = getCanonicalKbUrl(
      kbResolution.knowledgeBase,
      parsedKbUrl,
      searchParams.toString()
    )
    if (canonicalUrl) window.history.replaceState({}, '', canonicalUrl)
  }, [kbResolution, parsedKbUrl, searchParams])

  // Keep sidebar selection in sync with the current URL.
  // This handles initial load, client-side history updates, and browser back/forward.
  useEffect(() => {
    if (isGroupsLoading && !kbResolution) return

    // Exclude taskId-related params so that adding/removing taskId doesn't trigger re-sync
    // (which would call clearSelection and lose the current KB selection)
    // Support all three param formats for backward compatibility with existing URLs
    const navParams = new URLSearchParams(searchParams.toString())
    navParams.delete('taskId')
    navParams.delete('task_id')
    navParams.delete('taskid')
    const navUrlKey = `${scopeKey ?? ''}:${pathname}?${navParams.toString()}`
    if (kbResolution) {
      if (kbResolution.status === 'loading') return
      // A grouped refresh can clear the selection before the catalog resolves the same ID.
      const selectionKey = `${navUrlKey}:${kbResolution.status}:${kbResolution.status === 'resolved' ? kbResolution.knowledgeBase.id : ''}:${resolveViaCatalog}`
      if (lastSyncedUrlRef.current === selectionKey) return
      if (kbResolution.status === 'resolved') {
        if (resolveViaCatalog) selectKb(kbResolution.knowledgeBase, true)
        else selectKb(kbResolution.knowledgeBase)
        setLastResolved({
          routeKey,
          id: kbResolution.knowledgeBase.id,
          fromCatalog: resolveViaCatalog,
        })
      } else if (kbResolution.status !== 'error' || retainedKbId === undefined) {
        clearSelection()
      }
      lastSyncedUrlRef.current = selectionKey
      setInitialUrlSyncDone(true)
      return
    }
    if (lastSyncedUrlRef.current === navUrlKey && initialUrlSyncDone) return

    const kbParam = searchParams.get('kb')
    const groupParam = searchParams.get('group')

    if (kbParam !== null) {
      const kbId = parseKnowledgeBaseId(kbParam)
      const found = allKnowledgeBases.find(kb => kb.id === kbId)
      if (found) selectKb(found)
      else clearSelection()
    } else if (groupParam === 'all-groups') {
      selectGroups()
    } else if (groupParam?.startsWith('source:')) {
      const sourceViewId = groupParam.slice('source:'.length)
      if (sourceViewId) {
        selectSourceView(sourceViewId)
      } else {
        clearSelection()
      }
    } else if (groupParam) {
      selectGroup(groupParam)
    } else {
      clearSelection()
    }
    lastSyncedUrlRef.current = navUrlKey
    setInitialUrlSyncDone(true)
  }, [
    scopeKey,
    kbResolution,
    routeKey,
    retainedKbId,
    resolveViaCatalog,
    pathname,
    searchParams,
    allKnowledgeBases,
    isGroupsLoading,
    selectKb,
    selectGroup,
    selectGroups,
    selectSourceView,
    clearSelection,
    initialUrlSyncDone,
  ])

  const updateUrlParams = useCallback(
    (params: { kb?: number | null; group?: string | null }) => {
      if (params.kb !== undefined && params.kb !== null) return

      const isVirtualKbRoute = Boolean(
        pathname && parseKbUrl(pathname) && !pathname.startsWith('/knowledge/document/')
      )

      if (isVirtualKbRoute || initialKbName !== undefined || initialKbNamespace !== undefined) {
        const newSearchParams = new URLSearchParams()
        newSearchParams.set('type', 'document')
        if (params.group !== undefined && params.group !== null) {
          newSearchParams.set('group', params.group)
        }
        router.push(`/knowledge?${newSearchParams.toString()}`)
        return
      }

      const newSearchParams = new URLSearchParams(searchParams.toString())
      newSearchParams.set('type', 'document')
      newSearchParams.delete('kb')

      if (params.group !== undefined) {
        if (params.group === null) {
          newSearchParams.delete('group')
        } else {
          newSearchParams.set('group', params.group)
        }
      }

      router.replace(`?${newSearchParams.toString()}`, { scroll: false })
    },
    [router, searchParams, pathname, initialKbName, initialKbNamespace]
  )

  // Navigate to a KB by updating the URL via history.pushState without triggering
  // a Next.js page remount. Use this when switching KBs from the sidebar on a
  // detail page to avoid the full unmount-remount cycle that causes UI flickering.
  const navigateToKbViaHistory = useCallback(
    (
      kb: {
        id: number
        name: string
        namespace: string
        group_type?: string
        namespace_level?: string | null
      },
      allKbsWithGroupInfo: Array<{
        id: number
        name: string
        namespace: string
        group_type?: string
      }>
    ) => {
      const isOrganization =
        (kb.namespace_level ?? kb.group_type) === 'organization' ||
        allKbsWithGroupInfo.some(k => k.id === kb.id && k.group_type === 'organization')
      const kbPath = buildKbUrl(kb.namespace, kb.name, isOrganization, undefined, {
        knowledgeBaseId: kb.id,
      })
      window.history.pushState({}, '', kbPath)
    },
    []
  )

  return {
    initialUrlSyncDone,
    kbResolution,
    retainedKbId,
    retryKbResolution: resolveViaCatalog ? catalog.retry : undefined,
    updateUrlParams,
    navigateToKbViaHistory,
  }
}

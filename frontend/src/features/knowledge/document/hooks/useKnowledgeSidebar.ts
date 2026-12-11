// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * useKnowledgeSidebar - Hook for managing knowledge sidebar state.
 *
 * Combines favorites, recent access, and groups data for the sidebar.
 * Uses the optimized all-grouped API to solve N+1 query problem.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import client, { ApiError } from '@/apis/client'
import { useTranslation } from '@/hooks/useTranslation'
import {
  collectNavigationKnowledge,
  toKnowledgeBase,
  type KnowledgeBaseSelection,
  type NavigationKnowledgeBase,
} from '../navigation'
import { knowledgeBaseApi } from '@/apis/knowledge-base'
import { getKnowledgeBase, updateKnowledgeBase } from '@/apis/knowledge'
import { useKnowledgeCatalog } from '@/features/knowledge/useKnowledgeCatalog'
import { useUser } from '@/features/common/UserContext'
import type {
  KnowledgeBase,
  AllGroupedKnowledgeResponse,
  KnowledgeBaseWithGroupInfo,
  KbGroupInfo,
} from '@/types/knowledge'
import type { KbDataItem } from '../components/KnowledgeGroupListPage'
import type { Group } from '@/types/group'
import type { User } from '@/types/api'
import { filterKnowledgeBasesByAdvancedMode } from './useAdvancedKnowledgeMode'

// Storage keys
const RECENT_STORAGE_KEY = 'knowledge-recent-access'
const MAX_RECENT_ITEMS = 5

export type GroupType = 'personal' | 'group' | 'organization'

/** View mode for the knowledge page */
export type ViewMode = 'all' | 'group' | 'kb' | 'groups' | 'source'

export interface KnowledgeGroup {
  id: string
  type: GroupType
  name: string
  displayName: string
  kbCount: number
  group?: Group
}

export interface RecentAccessItem {
  kbId: number
  accessedAt: number
}

// Re-export KbGroupInfo from types for convenience
export type { KbGroupInfo } from '@/types/knowledge'

export interface VisibleKnowledgeBases {
  all: KnowledgeBase[]
  allWithGroupInfo: NavigationKnowledgeBase[]
  personalCreatedByMe: NavigationKnowledgeBase[]
  personalSharedWithMe: NavigationKnowledgeBase[]
}

export interface UseKnowledgeSidebarReturn {
  // Favorites
  favorites: KnowledgeBase[]
  isFavoritesLoading: boolean
  addFavorite: (kbId: number) => Promise<void>
  removeFavorite: (kbId: number) => Promise<void>
  reorderFavorites: (kbIds: number[]) => Promise<void>

  // Recent access
  recentItems: KnowledgeBase[]
  recentRequest: { pending: boolean; failed: boolean; retry: () => void }
  addRecentAccess: (kb: Pick<KnowledgeBase, 'id'>) => void
  clearRecentAccess: () => void

  // Groups
  groups: KnowledgeGroup[]
  isGroupsLoading: boolean

  // Selection
  selectedKbId: number | null
  selectedGroupId: string | null
  selectedSourceViewId: string | null
  selectedKb: KnowledgeBase | null
  detailRequest: { kbId: number; status: 'loading' | 'ready' | 'error' } | null
  retrySelectedKb: () => void
  selectKb: (kb: KnowledgeBase, fromCatalog?: boolean) => void
  syncKnowledgeBase: (kb: KnowledgeBase) => void
  saveKnowledgeBaseSettings: typeof updateKnowledgeBase
  viewRefreshErrors: number[]
  retryViewRefresh: (id: number) => Promise<void>
  selectGroup: (groupId: string) => void
  selectGroups: () => void
  selectSourceView: (sourceViewId: string) => void
  clearSelection: () => void
  removeInaccessibleKnowledgeBase: (kbId: number) => void

  // View mode
  viewMode: ViewMode
  selectAll: () => void
  filterGroupId: string | null
  setFilterGroupId: (groupId: string | null) => void

  // Raw KBs for navigation and ID lookups
  allKnowledgeBases: KnowledgeBase[]
  allKnowledgeBasesWithGroupInfo: NavigationKnowledgeBase[]
  // Filtered KBs for display
  visibleKnowledgeBases: VisibleKnowledgeBases

  // Get group info for a KB (accepts both KnowledgeBase and KnowledgeBaseWithGroupInfo)
  getKbGroupInfo: (kb: KbDataItem) => KbGroupInfo

  // Current user
  currentUser: User | null

  // Summary counts from backend
  summary?: {
    total_count: number
    personal_count: number
    group_count: number
    organization_count: number
  }

  scopeKey: string
  loadError: string | null
  listRevision: number
  hasLoaded: boolean
  hasCodeKnowledgeBases: boolean
  // Refresh
  refreshAll: () => Promise<void>
}

/**
 * Load recent access from localStorage
 */
function loadRecentAccess(key: string): RecentAccessItem[] {
  try {
    const saved = localStorage.getItem(key)
    return saved ? JSON.parse(saved) : []
  } catch {
    return []
  }
}

/**
 * Save recent access to localStorage
 */
function saveRecentAccess(key: string, items: RecentAccessItem[]) {
  try {
    localStorage.setItem(key, JSON.stringify(items))
  } catch {
    // Ignore storage errors
  }
}

function mergeKnowledgeBase(
  existing: KnowledgeBaseWithGroupInfo,
  updated: KnowledgeBase | Pick<KnowledgeBase, 'id' | 'kb_type'>
): KnowledgeBaseWithGroupInfo {
  if (!('name' in updated)) {
    return { ...existing, kb_type: updated.kb_type ?? existing.kb_type }
  }
  return {
    ...existing,
    name: updated.name,
    description: updated.description,
    namespace: updated.namespace,
    document_count: updated.document_count,
    kb_type: updated.kb_type || existing.kb_type,
    user_id: updated.user_id,
    updated_at: updated.updated_at,
    created_at: updated.created_at,
  }
}

function mapGroupedLibraries(
  data: AllGroupedKnowledgeResponse,
  update: (kb: KnowledgeBaseWithGroupInfo) => KnowledgeBaseWithGroupInfo
): AllGroupedKnowledgeResponse {
  return {
    ...data,
    personal: {
      created_by_me: data.personal.created_by_me.map(update),
      shared_with_me: data.personal.shared_with_me.map(update),
    },
    groups: data.groups.map(group => ({
      ...group,
      knowledge_bases: group.knowledge_bases.map(update),
    })),
    organization: {
      ...data.organization,
      knowledge_bases: data.organization.knowledge_bases.map(update),
    },
  }
}

type ViewSave = { pending: number; revision: number; overlapping: boolean; readRevision?: number }
type SavedViews = {
  revision: number
  byId: Map<number, { revision: number; type: NonNullable<KnowledgeBase['kb_type']> }>
}

function preserveSavedView<T extends { id: number; kb_type?: KnowledgeBase['kb_type'] }>(
  kb: T,
  views: SavedViews,
  readRevision: number
): T {
  const view = views.byId.get(kb.id)
  return view && view.revision > readRevision ? { ...kb, kb_type: view.type } : kb
}

export function useKnowledgeSidebar({
  showAdvancedKnowledge = false,
}: {
  showAdvancedKnowledge?: boolean
} = {}): UseKnowledgeSidebarReturn {
  const { user } = useUser()
  const { t } = useTranslation('knowledge')
  const scope = JSON.stringify([user?.id, client.getCacheScope()])
  const recentKey = `${RECENT_STORAGE_KEY}:${scope}`
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [stateScope, setStateScope] = useState(scope)
  const viewSaves = useRef(new Map<number, ViewSave>())
  const savedViews = useRef<SavedViews>({ revision: 0, byId: new Map() })
  const [viewRefreshErrors, setViewRefreshErrors] = useState<number[]>([])
  const requestRef = useRef(0)
  const latestSelectedKbIdRef = useRef<number | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [listRevision, setListRevision] = useState(0)
  const [hasLoaded, setHasLoaded] = useState(false)

  // Data state - using the new all-grouped API response
  const [allGroupedData, setAllGroupedData] = useState<AllGroupedKnowledgeResponse | null>(null)
  const isMetadataSnapshot = useRef(false)

  // Loading state
  const [isLoading, setIsLoading] = useState(true)
  const [isFavoritesLoading, setIsFavoritesLoading] = useState(false)

  // Favorites state (will be loaded from API when backend is ready)
  const [favorites, setFavorites] = useState<KnowledgeBase[]>([])

  // Recent access state
  const [recentAccessItems, setRecentAccessItems] = useState<RecentAccessItem[]>(() =>
    loadRecentAccess(recentKey)
  )

  // Selection state
  const [selectedKbId, setSelectedKbId] = useState<number | null>(null)
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null)
  const [selectedSourceViewId, setSelectedSourceViewId] = useState<string | null>(null)
  const [selectedKb, setSelectedKb] = useState<KnowledgeBase | null>(null)

  const [detailRequest, setDetailRequest] = useState<{
    kbId: number
    status: 'loading' | 'ready' | 'error'
  } | null>(null)
  const detailVersion = useRef(0)
  const detailTarget = useRef<{ kb: KnowledgeBase; fromCatalog: boolean } | null>(null)

  // View mode state
  const [viewMode, setViewMode] = useState<ViewMode>('all')
  const needsGroupedLibraries = viewMode === 'groups'
  const [filterGroupId, setFilterGroupId] = useState<string | null>(null)

  if (stateScope !== scope) {
    viewSaves.current = new Map()
    savedViews.current = { revision: 0, byId: new Map() }
    setViewRefreshErrors([])
    latestSelectedKbIdRef.current = null
    detailTarget.current = null
    setDetailRequest(null)
    detailVersion.current++
    setStateScope(scope)
    setAllGroupedData(null)
    isMetadataSnapshot.current = false
    setSelectedKbId(null)
    setSelectedKb(null)
    setSelectedGroupId(null)
    setSelectedSourceViewId(null)
    setViewMode('all')
    setFilterGroupId(null)
    setFavorites([])
    setRecentAccessItems(loadRecentAccess(recentKey))
    setIsLoading(true)
    setHasLoaded(false)
    setListRevision(0)
    setLoadError(null)
  }

  const loadInitialData = useCallback(
    async (revalidateSelected = false) => {
      if (scopeRef.current !== scope) return
      const request = ++requestRef.current
      const readRevision = savedViews.current.revision
      const current = () => scopeRef.current === scope && requestRef.current === request
      setIsLoading(true)
      setLoadError(null)
      const catalogTarget =
        revalidateSelected && (detailTarget.current?.fromCatalog || isMetadataSnapshot.current)
          ? latestSelectedKbIdRef.current
          : null
      const selectionGeneration = detailVersion.current
      if (catalogTarget !== null) {
        void getKnowledgeBase(catalogTarget, { cache: 'no-store' }).catch(error => {
          if (
            !current() ||
            latestSelectedKbIdRef.current !== catalogTarget ||
            detailVersion.current !== selectionGeneration
          )
            return
          if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
            latestSelectedKbIdRef.current = null
            setDetailRequest({ kbId: catalogTarget, status: 'error' })
            setSelectedKb(null)
            setSelectedKbId(null)
          }
        })
      }
      try {
        const response = await knowledgeBaseApi.getAllGrouped(
          needsGroupedLibraries
            ? undefined
            : {
                metadataOnly: true,
                includeCounts: true,
                includeCode: showAdvancedKnowledge,
              }
        )
        if (!current()) return
        isMetadataSnapshot.current = response.summary.shared_count != null
        setAllGroupedData(
          mapGroupedLibraries(response, kb =>
            preserveSavedView(kb, savedViews.current, readRevision)
          )
        )
        setHasLoaded(true)
        if (response.summary.shared_count == null && !detailTarget.current?.fromCatalog) {
          const ids = new Set(collectNavigationKnowledge(response).map(kb => kb.id))
          if (latestSelectedKbIdRef.current !== null && !ids.has(latestSelectedKbIdRef.current))
            latestSelectedKbIdRef.current = null
          setSelectedKb(prev => (prev && ids.has(prev.id) ? prev : null))
          setSelectedKbId(prev => (prev !== null && ids.has(prev) ? prev : null))
        }
      } catch (error) {
        if (current()) setLoadError(error instanceof Error ? error.message : String(error))
      } finally {
        if (current()) setIsLoading(false)
      }
    },
    [scope, needsGroupedLibraries, showAdvancedKnowledge]
  )

  useEffect(() => {
    if (user) void loadInitialData()
    else setIsLoading(false)
    return () => {
      requestRef.current++
    }
  }, [user?.id, loadInitialData])

  const allKnowledgeBasesWithGroupInfo = useMemo(
    () => (allGroupedData ? collectNavigationKnowledge(allGroupedData) : []),
    [allGroupedData]
  )
  const allKnowledgeBases = useMemo(
    () => allKnowledgeBasesWithGroupInfo.map(toKnowledgeBase),
    [allKnowledgeBasesWithGroupInfo]
  )
  const personalCreatedByMeRaw = useMemo(
    () =>
      allKnowledgeBasesWithGroupInfo.filter(
        kb => kb.user_id === user?.id && kb.namespace_level !== 'organization'
      ),
    [allKnowledgeBasesWithGroupInfo, user?.id]
  )
  const personalSharedWithMeRaw = useMemo(
    () =>
      allKnowledgeBasesWithGroupInfo.filter(
        kb => kb.user_id !== user?.id && kb.namespace_level !== 'organization'
      ),
    [allKnowledgeBasesWithGroupInfo, user?.id]
  )

  const visibleKnowledgeBases = useMemo<VisibleKnowledgeBases>(
    () => ({
      all: filterKnowledgeBasesByAdvancedMode(allKnowledgeBases, showAdvancedKnowledge),
      allWithGroupInfo: filterKnowledgeBasesByAdvancedMode(
        allKnowledgeBasesWithGroupInfo,
        showAdvancedKnowledge
      ),
      personalCreatedByMe: filterKnowledgeBasesByAdvancedMode(
        personalCreatedByMeRaw,
        showAdvancedKnowledge
      ),
      personalSharedWithMe: filterKnowledgeBasesByAdvancedMode(
        personalSharedWithMeRaw,
        showAdvancedKnowledge
      ),
    }),
    [
      allKnowledgeBases,
      allKnowledgeBasesWithGroupInfo,
      personalCreatedByMeRaw,
      personalSharedWithMeRaw,
      showAdvancedKnowledge,
    ]
  )

  const getKbGroupInfo = useCallback(
    (kb: KbDataItem): KbGroupInfo => {
      const grouped = allKnowledgeBasesWithGroupInfo.find(item => item.id === kb.id)
      const supplied = 'namespace_level' in kb ? (kb as NavigationKnowledgeBase) : undefined
      // A library shared from a group the user has not joined has no grouped
      // space fields; the supplied navigation row still names its space.
      const row =
        grouped && (grouped.namespace_level || grouped.namespace_display_name)
          ? grouped
          : (supplied ?? grouped)
      return {
        groupId: kb.namespace,
        groupName:
          row?.namespace_display_name ||
          t(
            kb.namespace === 'default'
              ? 'document.navigation.personalSpace'
              : 'document.navigation.unknownSpace'
          ),
        groupType:
          row?.namespace_level === 'organization'
            ? 'organization'
            : row?.namespace_level === 'personal'
              ? 'personal'
              : row?.namespace_level === 'group'
                ? 'group'
                : 'unknown',
      }
    },
    [allKnowledgeBasesWithGroupInfo, t]
  )

  const visibleCounts = useMemo(() => {
    const rows = visibleKnowledgeBases.allWithGroupInfo
    return {
      groupCounts: new Map(
        allGroupedData?.groups.map(group => [
          group.group_name,
          rows.filter(kb => kb.team_ids?.includes(group.group_name)).length,
        ]) ?? []
      ),
      summary: {
        total_count: rows.length,
        personal_count: visibleKnowledgeBases.personalCreatedByMe.length,
        group_count: rows.filter(kb => kb.team_ids?.length).length,
        organization_count: rows.filter(kb => kb.namespace_level === 'organization').length,
      },
    }
  }, [allGroupedData, visibleKnowledgeBases])

  // Build groups list with KB counts
  const groups = useMemo((): KnowledgeGroup[] => {
    if (!allGroupedData) return []

    const result: KnowledgeGroup[] = []

    // Personal group
    result.push({
      id: 'personal',
      type: 'personal',
      name: 'personal',
      displayName: t('document.navigation.personalSpace'),
      kbCount:
        allGroupedData.summary.shared_count == null
          ? visibleCounts.summary.personal_count
          : allGroupedData.summary.personal_count,
    })

    result.push({
      id: 'shared',
      type: 'personal',
      name: 'shared',
      displayName: t('document.navigation.shared'),
      kbCount:
        allGroupedData.summary.shared_count ?? visibleKnowledgeBases.personalSharedWithMe.length,
    })

    const companyNamespaces = new Set([
      allGroupedData.organization.namespace,
      ...allKnowledgeBasesWithGroupInfo
        .filter(kb => kb.namespace_level === 'organization')
        .map(kb => kb.namespace),
    ])
    const teamNames = new Map(
      allGroupedData.groups
        .filter(group => !companyNamespaces.has(group.group_name))
        .map(group => [group.group_name, group])
    )
    teamNames.forEach((group, name) => {
      result.push({
        id: 'group-' + name,
        type: 'group',
        name,
        displayName: group.group_display_name || name,
        kbCount:
          allGroupedData.summary.shared_count == null
            ? (visibleCounts.groupCounts.get(name) ?? 0)
            : group.kb_count,
      })
    })

    // Organization group
    result.push({
      id: 'organization',
      type: 'organization',
      name: allGroupedData.organization.namespace || 'organization',
      displayName: allGroupedData.organization.display_name || t('document.navigation.company'),
      kbCount:
        allGroupedData.summary.shared_count == null
          ? visibleCounts.summary.organization_count
          : allGroupedData.organization.kb_count,
    })

    return result
  }, [allGroupedData, allKnowledgeBasesWithGroupInfo, visibleCounts, visibleKnowledgeBases, t])

  const recentIds = recentAccessItems.map(item => item.kbId)
  const recentCatalog = useKnowledgeCatalog(
    {
      query: '',
      category: 'all',
      include_code: showAdvancedKnowledge,
      include_counts: false,
      candidate_ids: recentIds,
    },
    recentIds.length ? user?.id : undefined,
    listRevision,
    scope
  )
  const recentItems = useMemo(() => {
    const rows = new Map(recentCatalog.page?.items.map(row => [row.id, toKnowledgeBase(row)]))
    return recentAccessItems
      .map(item => rows.get(item.kbId))
      .filter((kb): kb is KnowledgeBase => kb !== undefined)
      .slice(0, MAX_RECENT_ITEMS)
  }, [recentAccessItems, recentCatalog.page])

  // Favorites management (placeholder - will use API when backend is ready)
  const addFavorite = useCallback(
    async (kbId: number) => {
      setIsFavoritesLoading(true)
      try {
        // TODO: Call API when backend is ready
        // await knowledgeBaseApi.addFavorite(kbId)
        const kb = allKnowledgeBases.find(k => k.id === kbId)
        if (kb) {
          setFavorites(prev => [...prev, kb])
        }
      } finally {
        setIsFavoritesLoading(false)
      }
    },
    [allKnowledgeBases]
  )

  const removeFavorite = useCallback(async (kbId: number) => {
    setIsFavoritesLoading(true)
    try {
      // TODO: Call API when backend is ready
      // await knowledgeBaseApi.removeFavorite(kbId)
      setFavorites(prev => prev.filter(kb => kb.id !== kbId))
    } finally {
      setIsFavoritesLoading(false)
    }
  }, [])

  const reorderFavorites = useCallback(async (kbIds: number[]) => {
    setIsFavoritesLoading(true)
    try {
      // TODO: Call API when backend is ready
      // await knowledgeBaseApi.reorderFavorites(kbIds)
      setFavorites(prev => {
        const kbMap = new Map(prev.map(kb => [kb.id, kb]))
        return kbIds.map(id => kbMap.get(id)).filter((kb): kb is KnowledgeBase => kb !== undefined)
      })
    } finally {
      setIsFavoritesLoading(false)
    }
  }, [])

  // Recent access management
  const addRecentAccess = useCallback(
    (kb: Pick<KnowledgeBase, 'id'>) => {
      setRecentAccessItems(prev => {
        const filtered = prev.filter(item => item.kbId !== kb.id)
        const newItem: RecentAccessItem = {
          kbId: kb.id,
          accessedAt: Date.now(),
        }
        const updated = [newItem, ...filtered].slice(0, MAX_RECENT_ITEMS)
        saveRecentAccess(recentKey, updated)
        return updated
      })
    },
    [recentKey]
  )

  const clearRecentAccess = useCallback(() => {
    setRecentAccessItems([])
    saveRecentAccess(recentKey, [])
  }, [recentKey])

  // Selection management
  const selectKb = useCallback(
    (kb: KnowledgeBaseSelection, fromCatalog = false) => {
      // Record the intended selection before starting any async work
      if (
        latestSelectedKbIdRef.current === kb.id &&
        detailRequest?.kbId === kb.id &&
        detailRequest.status !== 'error'
      )
        return
      const version = ++detailVersion.current
      detailTarget.current = { kb, fromCatalog }
      setDetailRequest({ kbId: kb.id, status: 'loading' })
      latestSelectedKbIdRef.current = kb.id
      setSelectedKbId(kb.id)
      setSelectedGroupId(null)
      setSelectedSourceViewId(null)
      setViewMode('kb')
      addRecentAccess(kb)

      // Set selectedKb immediately with available data to avoid flashing the empty state,
      // then fetch full KB data for fields omitted from grouped lists.
      setSelectedKb(kb)
      const selectedScope = scope
      const readRevision = savedViews.current.revision
      getKnowledgeBase(kb.id)
        .then(fullKb => {
          if (
            scopeRef.current !== selectedScope ||
            latestSelectedKbIdRef.current !== kb.id ||
            detailVersion.current !== version
          )
            return
          setDetailRequest({ kbId: kb.id, status: 'ready' })
          setSelectedKb(prev => {
            if (scopeRef.current !== selectedScope || latestSelectedKbIdRef.current !== kb.id)
              return prev
            const hydrated = preserveSavedView(fullKb, savedViews.current, readRevision)
            return fullKb.namespace === kb.namespace && kb.namespace_level !== undefined
              ? {
                  ...hydrated,
                  namespace_level: kb.namespace_level,
                  namespace_display_name: kb.namespace_display_name,
                }
              : hydrated
          })
        })
        .catch(error => {
          if (
            scopeRef.current !== selectedScope ||
            latestSelectedKbIdRef.current !== kb.id ||
            detailVersion.current !== version
          )
            return
          setDetailRequest({ kbId: kb.id, status: 'error' })
          if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
            latestSelectedKbIdRef.current = null
            setSelectedKb(null)
            setSelectedKbId(null)
          }
          console.error('Failed to fetch full knowledge base data:', error)
        })
    },
    [addRecentAccess, scope, detailRequest]
  )

  const syncKnowledgeBase = useCallback(
    (updatedKb: KnowledgeBase | Pick<KnowledgeBase, 'id' | 'kb_type'>) => {
      if (scopeRef.current !== scope) return
      setAllGroupedData(
        prev =>
          prev &&
          mapGroupedLibraries(prev, item =>
            item.id === updatedKb.id ? mergeKnowledgeBase(item, updatedKb) : item
          )
      )

      setSelectedKb(prev => {
        if (!prev || prev.id !== updatedKb.id) return prev
        return {
          ...prev,
          ...updatedKb,
        }
      })

      setFavorites(prev => prev.map(kb => (kb.id === updatedKb.id ? { ...kb, ...updatedKb } : kb)))

      setListRevision(value => value + 1)
    },
    [scope]
  )

  const syncSavedView = useCallback(
    (id: number, kb: KnowledgeBase) => {
      if (kb.id !== id || !kb.kb_type) return
      const views = savedViews.current
      views.byId.set(id, { type: kb.kb_type, revision: ++views.revision })
      syncKnowledgeBase({ id, kb_type: kb.kb_type })
      setViewRefreshErrors(previous => previous.filter(kbId => kbId !== id))
    },
    [syncKnowledgeBase]
  )

  const retryViewRefresh = useCallback(
    async (id: number) => {
      const saves = viewSaves.current
      const save = saves.get(id)
      if (
        scopeRef.current !== scope ||
        !save ||
        save.pending > 0 ||
        save.readRevision === save.revision
      )
        return
      const revision = save.revision
      save.readRevision = revision
      const current = () =>
        scopeRef.current === scope && viewSaves.current === saves && save.revision === revision
      try {
        const kb = await getKnowledgeBase(id, { cache: 'no-store' })
        if (current()) {
          syncSavedView(id, kb)
          saves.delete(id)
        }
      } catch {
        if (current()) {
          setViewRefreshErrors(previous => (previous.includes(id) ? previous : [...previous, id]))
        }
      } finally {
        if (current()) save.readRevision = undefined
      }
    },
    [scope, syncSavedView]
  )

  const saveKnowledgeBaseSettings = useCallback<typeof updateKnowledgeBase>(
    async (id, data) => {
      if (!data.kb_type) return updateKnowledgeBase(id, data)

      const saves = viewSaves.current
      const existing = saves.get(id)
      const save = existing ?? { pending: 0, revision: 0, overlapping: false }
      save.overlapping ||= existing !== undefined
      save.pending += 1
      save.revision += 1
      saves.set(id, save)

      const currentScope = () => scopeRef.current === scope && viewSaves.current === saves
      try {
        const updated = await updateKnowledgeBase(id, data)
        if (currentScope() && !save.overlapping) syncSavedView(id, updated)
        return updated
      } finally {
        save.pending -= 1
        if (currentScope() && save.pending === 0) {
          if (save.overlapping) void retryViewRefresh(id)
          else saves.delete(id)
        }
      }
    },
    [scope, syncSavedView, retryViewRefresh]
  )

  const selectGroup = useCallback((groupId: string) => {
    latestSelectedKbIdRef.current = null
    setSelectedGroupId(groupId)
    setSelectedKbId(null)
    setSelectedSourceViewId(null)
    setSelectedKb(null)
    setViewMode('group')
    setFilterGroupId(groupId.startsWith('group-') ? groupId : null)
  }, [])

  const selectAll = useCallback(() => {
    latestSelectedKbIdRef.current = null
    setSelectedGroupId(null)
    setSelectedKbId(null)
    setSelectedSourceViewId(null)
    setSelectedKb(null)
    setViewMode('all')
    setFilterGroupId(null)
  }, [])

  const selectGroups = useCallback(() => {
    latestSelectedKbIdRef.current = null
    setSelectedGroupId(null)
    setSelectedKbId(null)
    setSelectedSourceViewId(null)
    setSelectedKb(null)
    setViewMode('groups')
    setFilterGroupId(null)
  }, [])

  const selectSourceView = useCallback((sourceViewId: string) => {
    latestSelectedKbIdRef.current = null
    setSelectedGroupId(null)
    setSelectedKbId(null)
    setSelectedSourceViewId(sourceViewId)
    setSelectedKb(null)
    setViewMode('source')
    setFilterGroupId(null)
  }, [])

  const clearSelection = useCallback(() => {
    latestSelectedKbIdRef.current = null
    setSelectedKbId(null)
    setSelectedKb(null)
    setSelectedGroupId(null)
    setSelectedSourceViewId(null)
    setViewMode('all')
    setFilterGroupId(null)
  }, [])

  const removeInaccessibleKnowledgeBase = useCallback(
    (kbId: number) => {
      if (scopeRef.current !== scope) return
      requestRef.current++
      setIsLoading(false)
      if (latestSelectedKbIdRef.current === kbId) latestSelectedKbIdRef.current = null
      setSelectedKb(prev => (prev?.id === kbId ? null : prev))
      setSelectedKbId(prev => (prev === kbId ? null : prev))
      const retain = (items: KnowledgeBaseWithGroupInfo[]) => items.filter(item => item.id !== kbId)
      setAllGroupedData(prev =>
        prev
          ? {
              ...prev,
              personal: {
                created_by_me: retain(prev.personal.created_by_me),
                shared_with_me: retain(prev.personal.shared_with_me),
              },
              groups: prev.groups.map(group => ({
                ...group,
                knowledge_bases: retain(group.knowledge_bases),
              })),
              organization: {
                ...prev.organization,
                knowledge_bases: retain(prev.organization.knowledge_bases),
              },
            }
          : prev
      )
      setFavorites(prev => prev.filter(item => item.id !== kbId))
      setListRevision(value => value + 1)
      setRecentAccessItems(prev => {
        const next = prev.filter(item => item.kbId !== kbId)
        saveRecentAccess(recentKey, next)
        return next
      })
    },
    [scope, recentKey]
  )

  // Refresh all data
  const refreshAll = useCallback(async () => {
    setListRevision(value => value + 1)
    await loadInitialData(true)
  }, [loadInitialData])

  return {
    // Favorites
    favorites,
    isFavoritesLoading,
    addFavorite,
    removeFavorite,
    reorderFavorites,

    // Recent access
    recentItems,
    recentRequest: recentCatalog,
    addRecentAccess,
    clearRecentAccess,

    // Groups
    groups,
    isGroupsLoading: isLoading,

    // Selection
    selectedKbId,
    selectedGroupId,
    selectedSourceViewId,
    selectedKb,
    detailRequest,
    retrySelectedKb: () => {
      const target = detailTarget.current
      if (target && target.kb.id === detailRequest?.kbId) {
        selectKb(selectedKb ?? target.kb, target.fromCatalog)
      }
    },
    selectKb,
    syncKnowledgeBase,
    saveKnowledgeBaseSettings,
    viewRefreshErrors,
    retryViewRefresh,
    selectGroup,
    selectGroups,
    selectSourceView,
    clearSelection,
    removeInaccessibleKnowledgeBase,

    // View mode
    viewMode,
    selectAll,
    filterGroupId,
    setFilterGroupId,

    // Raw KBs for navigation and ID lookups
    allKnowledgeBases,
    allKnowledgeBasesWithGroupInfo,
    visibleKnowledgeBases,

    // Get group info for a KB
    getKbGroupInfo,

    // Current user
    currentUser: user,

    // Summary from backend
    summary:
      allGroupedData?.summary.shared_count == null
        ? hasLoaded
          ? visibleCounts.summary
          : undefined
        : allGroupedData.summary,

    scopeKey: scope,
    loadError,
    hasLoaded,
    hasCodeKnowledgeBases: allGroupedData?.summary.has_code_knowledge_bases ?? false,
    listRevision,
    // Refresh
    refreshAll,
  }
}

export default useKnowledgeSidebar

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  ArrowLeft,
  Bot,
  BrainCircuit,
  ChevronDown,
  Database,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  SquareTerminal,
  X,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { useTranslation } from '@/hooks/useTranslation'
import { useToast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { canEditContent } from '@/types/base-role'
import type { Team } from '@/types/api'
import { useApiScope } from '@/hooks/useApiScope'
import { getGroup } from '@/apis/groups'
import { listSkillMarketProviders, type SkillMarketProvider } from '@/apis/skillMarketplace'
import type { Group } from '@/types/group'
import { useUser } from '@/features/common/UserContext'
import { DiscoverResources } from './components/DiscoverResources'
import { FeaturedScenarios } from './components/FeaturedScenarios'
import { InstalledResources, SharedSkillActionsProvider } from './components/InstalledResources'
import { McpMarketplace } from './components/McpMarketplace'
import { MyResources } from './components/MyResources'
import { PublishedResources } from './components/PublishedResources'
import type { ResourceCreateRequest } from './components/ResourceCreateButton'
import { ResourceTypeFilter } from './components/ResourceTypeFilter'
import dynamic from 'next/dynamic'
import { CollaborationTemplateMarketplace } from './CollaborationTemplateMarketplace'
import { SkillMarketplaceSearch } from './components/SkillMarketplaceSearch'
import type { ManagedResourceType, ResourceNavigationType } from './types'
import {
  EXTERNAL_MARKETPLACE_PARAM,
  resolveExternalMarketplaceKey,
} from './externalMarketplaceDeepLink'
import { getResourceSearchPlaceholderKey } from './resourceSearch'
import { useTeamCapabilityGroups } from './useTeamCapabilityGroups'

type ActiveResourceNavigationType = Exclude<
  ResourceNavigationType,
  'all' | 'template' | 'workbench'
>

const discoverTypes: ActiveResourceNavigationType[] = ['agent', 'skill', 'mcp']
const mineTypes: ManagedResourceType[] = ['agent', 'skill', 'model', 'shell', 'retriever']
const coreCreateTypes: Array<{ type: ManagedResourceType; icon: typeof Bot }> = [
  { type: 'agent', icon: Bot },
  { type: 'skill', icon: Sparkles },
]
const advancedCreateTypes: Array<{ type: ManagedResourceType; icon: typeof Bot }> = [
  { type: 'model', icon: BrainCircuit },
  { type: 'shell', icon: SquareTerminal },
  { type: 'retriever', icon: Database },
]

type MineSource = 'all' | 'mine' | 'personal' | 'group' | 'system' | 'installed'

const mineSources: MineSource[] = ['all', 'mine', 'personal', 'group', 'system', 'installed']
const ALL_TEAM_SCOPES = ':all'

function isMineSource(value: string | null): value is MineSource {
  return mineSources.includes(value as MineSource)
}

function getGroupDisplayName(group: { name: string; display_name?: string | null }) {
  return group.display_name || group.name
}

const WorkbenchMarketplace = dynamic(() => import('./WorkbenchMarketplace'))

/** Dedicated workspaces never mount the discovery page or load its provider lists. */
export function ResourceLibraryPage() {
  const type = useSearchParams().get('type')
  if (type === 'workbench') return <WorkbenchMarketplace />
  if (type === 'template') return <CollaborationTemplateMarketplace />
  return <ScopedLibrary />
}

function ScopedLibrary() {
  const { key } = useApiScope()
  return <ResourceLibraryContent key={key} />
}

/** Resource library body with URL-driven marketplace search state. */
function ResourceLibraryContent() {
  const { t } = useTranslation('resource-library')
  const { toast } = useToast()
  const skillMarketProvidersLoadFailedLabel = t('external_skill_market.providers_load_failed')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const tabParam = searchParams.get('tab')
  const typeParam = searchParams.get('type')
  const isLegacyTeamView = tabParam === 'team'
  const isPublishedView = tabParam === 'published'
  const isMineView = tabParam === 'mine' || isLegacyTeamView || isPublishedView
  const availableTypes = isMineView ? mineTypes : discoverTypes
  const resourceType = availableTypes.includes(typeParam as ActiveResourceNavigationType)
    ? (typeParam as ActiveResourceNavigationType)
    : 'agent'
  const managedResourceType: ManagedResourceType = resourceType === 'mcp' ? 'agent' : resourceType
  const sourceParam = searchParams.get('source')
  const legacyScopeParam = searchParams.get('scope')
  const legacySource =
    legacyScopeParam === 'personal' || legacyScopeParam === 'group' ? legacyScopeParam : null
  const requestedSource = isLegacyTeamView
    ? 'group'
    : sourceParam ||
      legacySource ||
      (isMineView
        ? resourceType === 'agent' || resourceType === 'skill'
          ? 'mine'
          : 'personal'
        : null)
  const source = isMineSource(requestedSource) ? requestedSource : 'all'
  const supportsInstalledSource = resourceType === 'agent' || resourceType === 'skill'
  const supportsCreatedByMeSource = resourceType === 'agent' || resourceType === 'skill'
  const supportsSystemSource =
    resourceType === 'model' || resourceType === 'shell' || resourceType === 'retriever'
  const isUnsupportedSource =
    (source === 'installed' && !supportsInstalledSource) ||
    (source === 'system' && !supportsSystemSource) ||
    (source === 'personal' && supportsCreatedByMeSource) ||
    (source === 'mine' && !supportsCreatedByMeSource)
  const fallbackSource: MineSource = supportsCreatedByMeSource ? 'mine' : 'personal'
  const effectiveSource = isUnsupportedSource ? fallbackSource : source
  const keywordParam = searchParams.get('keyword') || ''
  const requestedMarketplaceParam = searchParams.get(EXTERNAL_MARKETPLACE_PARAM)
  const isMarketplaceSearch =
    !isMineView &&
    !requestedMarketplaceParam &&
    (resourceType === 'agent' || resourceType === 'skill') &&
    Boolean(keywordParam.trim())
  const selectedGroupName = searchParams.get('group')
  const { user } = useUser()
  const accountId = user?.id
  const [createRequest, setCreateRequest] = useState<
    (ResourceCreateRequest & { type: ManagedResourceType }) | null
  >(null)
  const needsGroupDirectory = isMineView && !isPublishedView && effectiveSource !== 'installed'
  const teamGroupState = useTeamCapabilityGroups({
    enabled: accountId !== undefined && (needsGroupDirectory || !!createRequest),
    accountId,
    initialGroupName: selectedGroupName || undefined,
  })
  const groupsByName = useMemo(
    () => new Map(teamGroupState.groups.map(group => [group.name, group])),
    [teamGroupState.groups]
  )
  const groupInCatalog = selectedGroupName ? groupsByName.get(selectedGroupName) : undefined
  const [linkedGroup, setLinkedGroup] = useState<{ accountId: number; group: Group } | null>(null)
  const selectedGroup =
    groupInCatalog ??
    (linkedGroup &&
    linkedGroup.accountId === accountId &&
    linkedGroup.group.name === selectedGroupName
      ? linkedGroup.group
      : null)
  const lookupLinkedGroup =
    isMineView &&
    effectiveSource === 'group' &&
    selectedGroupName &&
    !groupInCatalog &&
    teamGroupState.status !== 'loading'
      ? selectedGroupName
      : null

  useEffect(() => {
    if (!lookupLinkedGroup || accountId === undefined) return
    let active = true
    void getGroup(lookupLinkedGroup).then(
      group => {
        if (active) setLinkedGroup({ accountId, group })
      },
      () => {
        if (active) setLinkedGroup(null)
      }
    )
    return () => {
      active = false
    }
  }, [accountId, lookupLinkedGroup])

  const selectableGroups = useMemo(
    () =>
      selectedGroup && !groupInCatalog
        ? [selectedGroup, ...teamGroupState.groups]
        : teamGroupState.groups,
    [selectedGroup, groupInCatalog, teamGroupState.groups]
  )
  const selectedGroupLabel = selectedGroup
    ? getGroupDisplayName(selectedGroup)
    : selectedGroupName || t('sources.all_groups')
  const canAddToSelectedTeam = Boolean(
    selectedGroupName && selectedGroup && canEditContent(selectedGroup.my_role)
  )
  const isTeamAddMode =
    isMineView &&
    supportsInstalledSource &&
    effectiveSource === 'group' &&
    canAddToSelectedTeam &&
    searchParams.get('teamAction') === 'add'
  const [searchInput, setSearchInput] = useState(keywordParam)
  const [managedRevision, setManagedRevision] = useState(0)
  const contentRef = useRef<HTMLElement>(null)
  const [publishedRevision, setPublishedRevision] = useState(0)
  const [isAdvancedCreateOpen, setIsAdvancedCreateOpen] = useState(false)
  const [skillMarketProviders, setSkillMarketProviders] = useState<SkillMarketProvider[]>([])
  const [skillMarketProvidersError, setSkillMarketProvidersError] = useState('')
  const [skillMarketProvidersLoading, setSkillMarketProvidersLoading] = useState(false)
  const [skillMarketProvidersLoaded, setSkillMarketProvidersLoaded] = useState(false)
  const skillMarketProvidersRequestIdRef = useRef(0)
  const activeSkillMarketProviderKey =
    !isMineView && resourceType === 'skill'
      ? resolveExternalMarketplaceKey(skillMarketProviders, requestedMarketplaceParam)
      : null
  const createRequestId = useRef(0)
  const isExternalSkillMarketActive = Boolean(activeSkillMarketProviderKey)
  const headerKeywordParam = isExternalSkillMarketActive ? '' : keywordParam

  const replaceParams = useCallback(
    (updates: Record<string, string | null | undefined>) => {
      const params = new URLSearchParams(searchParams.toString())
      Object.entries(updates).forEach(([key, value]) => {
        if (value === null) {
          params.delete(key)
        } else if (value !== undefined) {
          params.set(key, value)
        }
      })
      const query = params.toString()
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
    },
    [pathname, router, searchParams]
  )
  useEffect(() => {
    const updates: Record<string, string | null> = {}
    if (typeParam && typeParam !== resourceType) updates.type = resourceType
    if (requestedMarketplaceParam && !isMineView && resourceType !== 'skill') {
      updates.type = 'skill'
    }
    if (requestedMarketplaceParam && isMineView) {
      updates[EXTERNAL_MARKETPLACE_PARAM] = null
    }
    if (isLegacyTeamView) {
      updates.tab = 'mine'
      updates.source = 'group'
    }
    if (legacySource) {
      if (!sourceParam) updates.source = legacySource
      updates.scope = null
    }
    if (isUnsupportedSource) updates.source = fallbackSource
    if (Object.keys(updates).length > 0) replaceParams(updates)
  }, [
    isLegacyTeamView,
    isMineView,
    legacySource,
    requestedMarketplaceParam,
    replaceParams,
    resourceType,
    sourceParam,
    isUnsupportedSource,
    fallbackSource,
    typeParam,
  ])

  useEffect(() => {
    setSearchInput(headerKeywordParam)
  }, [headerKeywordParam])

  /** Removes an unknown marketplace only after successful provider discovery. */
  useEffect(() => {
    if (
      !isMineView &&
      resourceType === 'skill' &&
      requestedMarketplaceParam &&
      !activeSkillMarketProviderKey &&
      skillMarketProvidersLoaded &&
      !skillMarketProvidersError
    ) {
      replaceParams({ [EXTERNAL_MARKETPLACE_PARAM]: null })
    }
  }, [
    activeSkillMarketProviderKey,
    isMineView,
    replaceParams,
    requestedMarketplaceParam,
    resourceType,
    skillMarketProvidersError,
    skillMarketProvidersLoaded,
  ])

  useEffect(() => {
    const requestId = ++skillMarketProvidersRequestIdRef.current
    if (isMineView || resourceType !== 'skill' || isMarketplaceSearch) {
      setSkillMarketProviders([])
      setSkillMarketProvidersError('')
      setSkillMarketProvidersLoading(false)
      setSkillMarketProvidersLoaded(false)
      return
    }

    setSkillMarketProvidersLoading(true)
    setSkillMarketProvidersLoaded(false)
    setSkillMarketProvidersError('')
    listSkillMarketProviders()
      .then(providers => {
        if (requestId !== skillMarketProvidersRequestIdRef.current) return
        setSkillMarketProviders(providers)
      })
      .catch(loadError => {
        if (requestId !== skillMarketProvidersRequestIdRef.current) return
        setSkillMarketProvidersError(
          loadError instanceof Error ? loadError.message : skillMarketProvidersLoadFailedLabel
        )
      })
      .finally(() => {
        if (requestId !== skillMarketProvidersRequestIdRef.current) return
        setSkillMarketProvidersLoading(false)
        setSkillMarketProvidersLoaded(true)
      })

    return () => {
      skillMarketProvidersRequestIdRef.current += 1
    }
  }, [isMarketplaceSearch, isMineView, resourceType, skillMarketProvidersLoadFailedLabel])

  const retrySkillMarketProviders = () => {
    const requestId = ++skillMarketProvidersRequestIdRef.current
    setSkillMarketProvidersError('')
    setSkillMarketProvidersLoading(true)
    setSkillMarketProvidersLoaded(false)
    listSkillMarketProviders()
      .then(providers => {
        if (requestId !== skillMarketProvidersRequestIdRef.current) return
        setSkillMarketProviders(providers)
      })
      .catch(loadError => {
        if (requestId !== skillMarketProvidersRequestIdRef.current) return
        setSkillMarketProvidersError(
          loadError instanceof Error ? loadError.message : skillMarketProvidersLoadFailedLabel
        )
      })
      .finally(() => {
        if (requestId !== skillMarketProvidersRequestIdRef.current) return
        setSkillMarketProvidersLoading(false)
        setSkillMarketProvidersLoaded(true)
      })
  }

  const handleNewCapabilityType = (type: ManagedResourceType) => {
    createRequestId.current += 1
    setCreateRequest({
      id: createRequestId.current,
      type,
      publishAfterCreate: false,
      marketplaceTags: [],
      target: { scope: 'personal' },
    })
  }

  const createActionHandled = useRef(false)
  useEffect(() => {
    const requestedCreateAgent =
      searchParams.get('action') === 'create-agent' && resourceType === 'agent'

    if (!requestedCreateAgent) {
      createActionHandled.current = false
      return
    }
    if (createActionHandled.current) {
      return
    }
    createActionHandled.current = true
    handleNewCapabilityType('agent')
    replaceParams({ action: null })
  }, [replaceParams, resourceType, searchParams])

  const handleResourceCreated = () => {
    setCreateRequest(null)
    setManagedRevision(revision => revision + 1)
    setPublishedRevision(revision => revision + 1)
  }

  const handleTeamSaved = (_team: Team, created: boolean) => {
    toast({ title: t(created ? 'agent_saved.created' : 'agent_saved.updated') })
    if (!created) return

    replaceParams({
      tab: 'mine',
      type: 'agent',
      source: 'mine',
      sort: 'latest',
      keyword: null,
      group: null,
      scope: null,
      mode: null,
      tag: null,
      [EXTERNAL_MARKETPLACE_PARAM]: null,
      teamAction: null,
      action: null,
      modelCategory: null,
    })
    if (contentRef.current) contentRef.current.scrollTop = 0
  }

  const handleCreateRequestClose = () => {
    setCreateRequest(null)
    setManagedRevision(revision => revision + 1)
  }

  /** Applies the header keyword to the active market and clears the tag filter. */
  const handleSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!isMineView) {
      const nextKeyword = searchInput.trim()
      replaceParams({
        keyword: nextKeyword || null,
        tag: nextKeyword ? null : undefined,
      })
      return
    }
    replaceParams({ keyword: searchInput.trim() || null })
  }

  /** Selects an external marketplace and persists it in the URL. */
  const handleExternalMarketplaceChange = (key: string | null) => {
    // Leaving a marketplace through the tag row is written together with the
    // tag by DiscoverResources, so only entering a marketplace updates the URL here.
    if (key) {
      replaceParams({
        [EXTERNAL_MARKETPLACE_PARAM]: key,
        keyword: null,
      })
    }
  }

  /** Toggles between discovery and My Capabilities, resetting cross-view filters. */
  const handleViewToggle = () => {
    if (isMineView) {
      replaceParams({
        tab: null,
        type: discoverTypes.includes(resourceType) ? resourceType : 'agent',
        source: null,
        group: null,
        keyword: null,
        [EXTERNAL_MARKETPLACE_PARAM]: null,
        sort: null,
        mode: null,
        modelCategory: null,
        teamAction: null,
      })
      return
    }

    replaceParams({
      tab: 'mine',
      source: null,
      group: null,
      keyword: null,
      [EXTERNAL_MARKETPLACE_PARAM]: null,
      teamAction: null,
    })
  }

  /** Switches resource types while resetting filters that no longer apply. */
  const handleTypeChange = (nextType: ResourceNavigationType | 'all') => {
    if (nextType === 'template' || nextType === 'workbench') {
      replaceParams({
        type: nextType,
        tab: null,
        keyword: null,
        source: null,
        group: null,
        [EXTERNAL_MARKETPLACE_PARAM]: null,
      })
      return
    }
    if (nextType === 'all') return
    const nextSupportsInstalledSource = nextType === 'agent' || nextType === 'skill'
    const nextSupportsCreatedByMeSource = nextType === 'agent' || nextType === 'skill'
    const nextSupportsSystemSource =
      nextType === 'model' || nextType === 'shell' || nextType === 'retriever'
    const shouldResetSource =
      (effectiveSource === 'installed' && !nextSupportsInstalledSource) ||
      (effectiveSource === 'system' && !nextSupportsSystemSource) ||
      (effectiveSource === 'personal' && nextSupportsCreatedByMeSource) ||
      (effectiveSource === 'mine' && !nextSupportsCreatedByMeSource)
    const nextFallbackSource = nextSupportsCreatedByMeSource ? 'mine' : 'personal'

    replaceParams({
      type: nextType,
      source: shouldResetSource ? nextFallbackSource : undefined,
      group: effectiveSource === 'group' ? undefined : null,
      keyword: null,
      [EXTERNAL_MARKETPLACE_PARAM]: null,
      sort: null,
      mode: null,
      modelCategory: null,
      teamAction: null,
    })
  }

  const handleSourceChange = (nextSource: MineSource) => {
    replaceParams({
      tab: 'mine',
      source: nextSource,
      group: nextSource === 'group' ? undefined : null,
      keyword: null,
      [EXTERNAL_MARKETPLACE_PARAM]: null,
      teamAction: null,
    })
  }

  const renderCreateItem = ({ type, icon: Icon }: (typeof coreCreateTypes)[number]) => (
    <DropdownMenuItem
      key={type}
      className="min-h-12 gap-3 px-3"
      onSelect={() => handleNewCapabilityType(type)}
      data-testid={`new-capability-type-${type}`}
    >
      <Icon className="h-5 w-5 text-primary" aria-hidden />
      <span className="flex flex-col">
        <span className="font-medium">{t(`filters.${type}`)}</span>
        <span className="text-xs text-text-muted">
          {t(`new_capability.type_descriptions.${type}`)}
        </span>
      </span>
    </DropdownMenuItem>
  )

  const showsInstalledResources = effectiveSource === 'installed' && supportsInstalledSource
  const showsTeamSkills =
    effectiveSource === 'group' && supportsInstalledSource && managedResourceType === 'skill'
  const usesSharedSkillActions =
    isMineView && !isPublishedView && !isTeamAddMode && (showsInstalledResources || showsTeamSkills)

  const renderContent = () => {
    if (!isMineView) {
      if (resourceType === 'mcp') {
        return (
          <McpMarketplace
            initialKeyword={keywordParam}
            onKeywordChange={nextKeyword => replaceParams({ keyword: nextKeyword || null })}
          />
        )
      }
      if (isMarketplaceSearch) {
        return <DiscoverResources resourceType={resourceType} hideSearch />
      }
      if (resourceType === 'skill' && requestedMarketplaceParam && skillMarketProvidersLoading) {
        return (
          <div
            className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
            aria-label={t('states.loading')}
            data-testid="skill-marketplace-providers-loading"
          >
            {Array.from({ length: 8 }).map((_, index) => (
              <Skeleton key={index} className="h-[180px] rounded-lg" />
            ))}
          </div>
        )
      }
      return (
        <>
          {resourceType === 'agent' && <FeaturedScenarios />}
          {resourceType === 'skill' && skillMarketProvidersError && (
            <div
              className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-3"
              role="alert"
              data-testid="skill-marketplace-providers-error"
            >
              <p className="min-w-0 text-sm text-destructive">
                {skillMarketProvidersLoadFailedLabel}: {skillMarketProvidersError}
              </p>
              <Button
                type="button"
                variant="outline"
                className="h-10 shrink-0"
                onClick={retrySkillMarketProviders}
                data-testid="skill-marketplace-providers-retry"
              >
                <RefreshCw className="h-4 w-4" aria-hidden />
                {t('actions.retry')}
              </Button>
            </div>
          )}
          <DiscoverResources
            resourceType={resourceType}
            systemOnly
            hideSearch
            externalMarketplaces={
              resourceType === 'skill'
                ? skillMarketProviders.map(provider => ({
                    key: provider.key,
                    label: provider.name,
                    content: (
                      <SkillMarketplaceSearch
                        key={provider.key}
                        provider={provider}
                        namespace="default"
                        initialKeyword={keywordParam}
                        onKeywordChange={nextKeyword =>
                          replaceParams({ keyword: nextKeyword || null })
                        }
                        onSkillsChange={() => setManagedRevision(revision => revision + 1)}
                      />
                    ),
                  }))
                : []
            }
            activeExternalMarketplaceKey={activeSkillMarketProviderKey}
            onExternalMarketplaceChange={handleExternalMarketplaceChange}
          />
        </>
      )
    }
    if (isPublishedView) {
      return <PublishedResources key={publishedRevision} resourceType={managedResourceType} />
    }
    if (isTeamAddMode && selectedGroupName) {
      return (
        <DiscoverResources
          resourceType={managedResourceType === 'agent' ? 'agent' : 'skill'}
          targetNamespace={selectedGroupName}
          hideSearch
        />
      )
    }
    if (showsInstalledResources) {
      return (
        <InstalledResources
          key={`installed:${resourceType}`}
          resourceType={managedResourceType === 'agent' ? 'agent' : 'skill'}
          keyword={keywordParam}
        />
      )
    }
    if (effectiveSource === 'group' && supportsInstalledSource) {
      const groupError =
        teamGroupState.status === 'error' ? (
          <div
            className="flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-lg border border-border bg-surface p-6 text-center"
            data-testid="team-resources-error"
          >
            <p className="text-sm text-text-secondary">{t('states.error')}</p>
            <Button
              type="button"
              variant="outline"
              className="h-11 min-w-[44px]"
              onClick={() => void teamGroupState.reload()}
              data-testid="team-resources-retry-button"
            >
              <RefreshCw className="h-4 w-4" aria-hidden />
              {t('actions.retry')}
            </Button>
          </div>
        ) : null
      if (groupError && (!selectedGroupName || managedResourceType === 'agent')) {
        return groupError
      }
      if (!selectedGroupName && teamGroupState.status === 'loading') {
        return (
          <div
            className="flex min-h-[260px] items-center justify-center rounded-lg border border-border bg-surface p-6 text-sm text-text-secondary"
            data-testid="team-resources-loading"
          >
            {t('states.loading')}
          </div>
        )
      }
      if (managedResourceType === 'agent') {
        return (
          <MyResources
            groups={selectableGroups}
            onTeamSaved={handleTeamSaved}
            key={`${managedRevision}:agent:group:${selectedGroupName || 'all'}`}
            allowedTypes={['agent']}
            fixedSource="group"
            fixedGroup={selectedGroupName}
            hideSourceControls
            hideTypeControls
            hideManagerCreateActions
            hideSortControls
            hideTeamModeFilter
            searchQuery={keywordParam}
          />
        )
      }
      return (
        <div data-testid="team-skill-resources">
          {groupError}
          <InstalledResources
            resourceType="skill"
            keyword={keywordParam}
            groupNamespaces={
              selectedGroupName
                ? [selectedGroupName]
                : teamGroupState.groups.map(group => group.name)
            }
            groups={selectableGroups}
          />
        </div>
      )
    }

    const fixedSource = effectiveSource as Exclude<MineSource, 'installed'>
    return (
      <MyResources
        groups={selectableGroups}
        onTeamSaved={handleTeamSaved}
        key={`${managedRevision}:${managedResourceType}:${effectiveSource}:${selectedGroupName || 'all'}`}
        allowedTypes={[managedResourceType]}
        fixedSource={fixedSource}
        fixedGroup={effectiveSource === 'group' ? selectedGroupName : undefined}
        hideSourceControls
        hideTypeControls
        hideManagerCreateActions
        hideSortControls
        hideTeamModeFilter
        hideModelCategoryFilter
        searchQuery={keywordParam}
      />
    )
  }

  const sourceOptions: MineSource[] = [
    'all',
    supportsCreatedByMeSource ? 'mine' : 'personal',
    'group',
    ...(supportsSystemSource ? (['system'] as const) : []),
    ...(supportsInstalledSource ? (['installed'] as const) : []),
  ]
  const pageTitle = isMineView ? t('mine.title') : t('title')
  const pageDescription = isMineView ? t('mine.description') : t('description')
  const headerSearchPlaceholderKey = isMineView
    ? showsTeamSkills
      ? 'search.team_skill_placeholder'
      : getResourceSearchPlaceholderKey(managedResourceType)
    : resourceType === 'agent' || resourceType === 'skill'
      ? getResourceSearchPlaceholderKey(resourceType)
      : 'search.placeholder'

  return (
    <main ref={contentRef} className="h-full overflow-y-auto bg-base text-text-primary">
      <div className="mx-auto flex w-full max-w-[1600px] flex-col px-4 pb-8 pt-5 sm:px-6 lg:px-8">
        <section className="flex flex-col gap-5" data-testid="resource-library-header">
          <header className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div>
              <h1 className="text-2xl font-semibold tracking-tight">{pageTitle}</h1>
              <p className="mt-1 text-sm text-text-secondary">{pageDescription}</p>
            </div>
            <div className="flex w-full min-w-0 gap-2 sm:w-auto">
              <Button
                type="button"
                variant="outline"
                className="h-11 flex-1 rounded-xl px-5 sm:flex-none lg:h-10"
                onClick={handleViewToggle}
                data-testid="resource-library-view-toggle"
              >
                {t(isMineView ? 'actions.back_to_library' : 'actions.my_capabilities')}
              </Button>
              <DropdownMenu
                onOpenChange={open => {
                  if (!open) setIsAdvancedCreateOpen(false)
                }}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="primary"
                    className="h-11 min-w-[44px] flex-1 rounded-xl px-5 sm:flex-none lg:h-10"
                    data-testid="new-capability-button"
                  >
                    <Plus className="h-4 w-4" aria-hidden />
                    {t('actions.new_capability')}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-72 p-2"
                  data-testid="new-capability-menu"
                >
                  <DropdownMenuLabel className="text-xs text-text-muted">
                    {t('new_capability.common')}
                  </DropdownMenuLabel>
                  {coreCreateTypes.map(renderCreateItem)}
                  <DropdownMenuSeparator />
                  <Collapsible open={isAdvancedCreateOpen} onOpenChange={setIsAdvancedCreateOpen}>
                    <CollapsibleTrigger asChild>
                      <DropdownMenuItem
                        className="min-h-11 px-3"
                        onSelect={event => event.preventDefault()}
                        data-testid="new-capability-advanced"
                      >
                        <span className="flex flex-1 flex-col">
                          <span className="font-medium">{t('new_capability.advanced')}</span>
                          <span className="text-xs font-normal text-text-muted">
                            {t('new_capability.advanced_description')}
                          </span>
                        </span>
                        <ChevronDown
                          className={cn(
                            'h-4 w-4 text-text-muted transition-transform',
                            isAdvancedCreateOpen && 'rotate-180'
                          )}
                          aria-hidden
                        />
                      </DropdownMenuItem>
                    </CollapsibleTrigger>
                    <CollapsibleContent
                      className="mt-1 space-y-1 border-l border-border pl-2"
                      data-testid="new-capability-advanced-content"
                    >
                      {advancedCreateTypes.map(renderCreateItem)}
                    </CollapsibleContent>
                  </Collapsible>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </header>

          {!isPublishedView && (
            <div className="flex flex-col gap-3 border-b border-border">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <ResourceTypeFilter
                  value={resourceType}
                  onValueChange={handleTypeChange}
                  filters={availableTypes}
                  marketLabels={!isMineView}
                />
                {(isMineView || resourceType === 'agent' || resourceType === 'skill') && (
                  <form
                    className="relative min-w-0 flex-1 pb-3 sm:w-[320px] sm:max-w-[360px]"
                    onSubmit={handleSearch}
                    data-testid="resource-library-header-search"
                  >
                    <Search
                      className="pointer-events-none absolute left-3 top-[22px] h-4 w-4 -translate-y-1/2 text-text-muted"
                      aria-hidden
                    />
                    <Input
                      value={searchInput}
                      onChange={event => setSearchInput(event.target.value)}
                      placeholder={t(headerSearchPlaceholderKey)}
                      className="h-11 rounded-xl border-border bg-surface pl-9 pr-12"
                      data-testid="resource-library-header-search-input"
                    />
                    {searchInput && (
                      <button
                        type="button"
                        className="absolute right-0 top-[22px] flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted hover:bg-muted hover:text-text-primary"
                        aria-label={t('actions.clear_search')}
                        onClick={() => {
                          setSearchInput('')
                          replaceParams({ keyword: null })
                        }}
                        data-testid="resource-library-header-search-clear"
                      >
                        <X className="h-4 w-4" aria-hidden />
                      </button>
                    )}
                    <button
                      type="submit"
                      className="sr-only"
                      data-testid="resource-library-header-search-button"
                    >
                      {t('actions.search')}
                    </button>
                  </form>
                )}
              </div>

              {isMineView && (
                <div
                  className="flex min-w-0 flex-col gap-2 pb-2 sm:flex-row sm:items-center"
                  data-testid="resource-library-source-controls"
                >
                  <Select
                    value={effectiveSource}
                    onValueChange={value => handleSourceChange(value as MineSource)}
                  >
                    <SelectTrigger
                      className="h-11 w-full bg-surface sm:hidden"
                      aria-label={t('fields.source')}
                      data-testid="resource-library-source-select"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {sourceOptions.map(item => (
                        <SelectItem
                          key={item}
                          value={item}
                          data-testid={`resource-library-source-${item}-option`}
                        >
                          {t(`sources.${item}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <div
                    className="hidden h-11 items-center gap-1 rounded-xl border border-border bg-surface p-1 sm:flex"
                    role="group"
                    aria-label={t('fields.source')}
                    data-testid="resource-library-source-segments"
                  >
                    {sourceOptions.map(item => {
                      const isActive = effectiveSource === item
                      return (
                        <button
                          key={item}
                          type="button"
                          aria-pressed={isActive}
                          onClick={() => handleSourceChange(item)}
                          className={cn(
                            'h-9 shrink-0 rounded-lg px-3 text-sm font-medium transition-colors',
                            isActive
                              ? 'bg-primary/10 text-primary shadow-sm'
                              : 'text-text-secondary hover:bg-muted hover:text-text-primary'
                          )}
                          data-testid={`resource-library-source-${item}-button`}
                        >
                          {t(`sources.${item}`)}
                        </button>
                      )
                    })}
                  </div>

                  {effectiveSource === 'group' && (
                    <Select
                      value={selectedGroupName || ALL_TEAM_SCOPES}
                      onValueChange={value =>
                        replaceParams({
                          group: value === ALL_TEAM_SCOPES ? null : value,
                          ...(managedResourceType === 'skill' ? {} : { keyword: null }),
                          teamAction: null,
                        })
                      }
                    >
                      <SelectTrigger
                        className="h-11 w-full min-w-0 bg-surface sm:w-[180px] [&>svg]:shrink-0"
                        title={selectedGroupLabel}
                        aria-label={t('fields.team_scope')}
                        data-testid="resource-library-team-select"
                      >
                        <span className="min-w-0 flex-1 truncate text-left">
                          <SelectValue>{selectedGroupLabel}</SelectValue>
                        </span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem
                          value={ALL_TEAM_SCOPES}
                          data-testid="resource-library-team-all-option"
                        >
                          {t('sources.all_groups')}
                        </SelectItem>
                        {selectableGroups.map(group => (
                          <SelectItem
                            key={group.id}
                            value={group.name}
                            data-testid={`resource-library-team-${group.name === 'all' ? 'group:all' : group.name}-option`}
                          >
                            {getGroupDisplayName(group)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  {supportsInstalledSource &&
                    effectiveSource === 'group' &&
                    canAddToSelectedTeam && (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11 shrink-0 rounded-xl px-4"
                        onClick={() =>
                          replaceParams({
                            teamAction: isTeamAddMode ? null : 'add',
                            keyword: null,
                          })
                        }
                        data-testid={
                          isTeamAddMode
                            ? 'resource-library-team-current-button'
                            : 'resource-library-team-add-button'
                        }
                      >
                        {isTeamAddMode ? (
                          <ArrowLeft className="h-4 w-4" aria-hidden />
                        ) : (
                          <Plus className="h-4 w-4" aria-hidden />
                        )}
                        {t(isTeamAddMode ? 'actions.view_capabilities' : 'actions.add_capability')}
                      </Button>
                    )}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="pt-3" data-testid="resource-library-content">
          <SharedSkillActionsProvider>
            {usesSharedSkillActions ? renderContent() : null}
          </SharedSkillActionsProvider>
          {teamGroupState.status === 'error' &&
            (needsGroupDirectory || createRequest) &&
            !(effectiveSource === 'group' && supportsInstalledSource) && (
              <div role="alert">
                {t('messages.groups_load_failed')}
                <Button
                  variant="outline"
                  data-testid="my-resources-retry-groups"
                  onClick={() => void teamGroupState.reload()}
                >
                  {t('common:actions.retry')}
                </Button>
              </div>
            )}
          {!usesSharedSkillActions && renderContent()}
        </section>
      </div>

      {createRequest && (
        <MyResources
          groups={selectableGroups}
          onTeamSaved={handleTeamSaved}
          allowedTypes={[createRequest.type]}
          fixedSource="personal"
          hideSourceControls
          createRequest={createRequest}
          onResourceCreated={handleResourceCreated}
          onCreateRequestClose={handleCreateRequestClose}
          creationOnly
        />
      )}
    </main>
  )
}

export default ResourceLibraryPage

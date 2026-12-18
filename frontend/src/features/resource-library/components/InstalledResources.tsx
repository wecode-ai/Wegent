// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Eye, MoreHorizontal, Plug, RefreshCw, Settings2, Unlink } from 'lucide-react'

import { resourceLibraryApi } from '@/apis/resourceLibrary'
import {
  addSkillToMyDefault,
  fetchMyDefaultSkillBindings,
  removeSkillFromMyDefault,
  updateSkillFromGit,
  type SkillBinding,
  type UnifiedSkill,
} from '@/apis/skills'
import { getResourceGridClassName } from '@/components/common/resourceCardLayout'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import {
  buildTeamTargetHref,
  getBindModesTargetPage,
} from '@/features/tasks/components/selector/team-selector-utils'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'
import { useUser } from '@/features/common/UserContext'
import type { Team } from '@/types/api'
import type { Group } from '@/types/group'
import type { ResourceLibraryInstall, ResourceLibraryListing } from '../types'
import { matchesResourceSearch } from '../resourceSearch'
import { ResourceDetailDrawer } from './ResourceDetailDrawer'
import { ResourceListingCard } from './ResourceListingCard'
import { SharedSkillCardActions } from './SharedSkillCardActions'
import { AutoEnabledSkillConfigDialog } from '@/features/settings/components/skills/AutoEnabledSkillConfigDialog'
import { TeamApiCallButton } from '@/features/settings/components/TeamApiCallButton'

type InstalledResourceType = 'agent' | 'skill'

const INSTALLS_PAGE_LIMIT = 100

interface InstalledResourcesProps {
  resourceType: InstalledResourceType
  keyword?: string
  groupNamespaces?: string[]
  groups?: Group[]
}

interface InstalledResource extends ResourceLibraryInstall {
  listing: ResourceLibraryListing
  inMyDefault: boolean
}

function hasInstalledListing(
  install: ResourceLibraryInstall
): install is ResourceLibraryInstall & { listing: ResourceLibraryListing } {
  return install.install_status === 'installed' && Boolean(install.listing)
}

function normalizeInstalls(
  items: ResourceLibraryInstall[],
  defaultChanges: ReadonlyMap<number, boolean>
): InstalledResource[] {
  const installsById = new Map<number, InstalledResource>()

  items.filter(hasInstalledListing).forEach(install => {
    if (installsById.has(install.id)) return

    installsById.set(install.id, {
      ...install,
      inMyDefault:
        defaultChanges.get(install.installed_reference.skill_id ?? install.listing_id) ??
        install.listing.is_installed,
      listing: {
        ...install.listing,
        is_installed: true,
      },
    })
  })

  return Array.from(installsById.values())
}

const EMPTY_INSTALLS: InstalledResource[] = []

function matchesKeyword(listing: ResourceLibraryListing, keyword: string): boolean {
  if (!keyword) return true

  return [listing.name, listing.display_name, listing.description].some(value =>
    value?.toLowerCase().includes(keyword)
  )
}

function buildAgentUseHref(listing: ResourceLibraryListing, teamId: number): string {
  return buildTeamTargetHref(
    getBindModesTargetPage(listing.bind_modes, 'all'),
    new URLSearchParams({ teamId: String(teamId) })
  )
}

function buildInstalledAgentTeam(install: InstalledResource): Team | null {
  const teamId = install.installed_reference.team_id
  if (typeof teamId !== 'number') return null

  const { listing } = install
  return {
    id: teamId,
    name: install.installed_reference.name || listing.name,
    displayName: listing.display_name || listing.name,
    namespace: install.installed_reference.namespace || 'default',
    description: listing.description || '',
    bots: [],
    workflow: {},
    is_active: true,
    user_id: install.user_id,
    created_at: listing.created_at,
    updated_at: listing.updated_at,
    bind_mode: listing.bind_modes as Team['bind_mode'],
    publication_status: listing.status === 'archived' ? 'archived' : 'published',
  }
}

function buildConfigurableSkill(install: InstalledResource, binding?: SkillBinding): UnifiedSkill {
  const { listing } = install
  const skillId = install.installed_reference.skill_id ?? listing.id

  return {
    id: skillId,
    name: binding?.skill_ref.name || install.installed_reference.name || listing.name,
    namespace: binding?.skill_ref.namespace || install.installed_reference.namespace || 'default',
    description: listing.description || '',
    displayName: listing.display_name,
    version: listing.current_version?.version,
    tags: listing.tags,
    is_active: true,
    is_public: binding?.skill_ref.is_public ?? listing.publisher_user_id === 0,
    user_id: listing.publisher_user_id,
    availability: { inMyDefault: true },
    created_at: listing.created_at,
    updated_at: listing.updated_at,
  }
}

async function loadAllInstallPages(
  loadPage: (page: number) => Promise<{ items: ResourceLibraryInstall[]; total: number }>,
  onPartialPage?: (items: ResourceLibraryInstall[], page: number) => boolean
): Promise<ResourceLibraryInstall[]> {
  const installs: ResourceLibraryInstall[] = []
  let page = 1

  while (true) {
    const response = await loadPage(page)
    if (response.items.length === 0) break

    installs.push(...response.items)
    if (installs.length >= response.total) break
    if (onPartialPage && !onPartialPage(installs, page)) break

    page += 1
  }

  return installs
}

export function InstalledResources(props: InstalledResourcesProps) {
  const pendingGitSkillIds = useRef(new Set<number>())
  const [updatingGitSkillIds, setUpdatingGitSkillIds] = useState<ReadonlySet<number>>(
    () => new Set()
  )
  const [gitUpdateRevision, setGitUpdateRevision] = useState(0)

  const updateSharedSkillFromGit = useCallback(async (skillId: number) => {
    const updating = pendingGitSkillIds.current
    if (updating.has(skillId)) return false
    updating.add(skillId)
    setUpdatingGitSkillIds(new Set(updating))
    try {
      await updateSkillFromGit(skillId)
      setGitUpdateRevision(revision => revision + 1)
      return true
    } finally {
      updating.delete(skillId)
      setUpdatingGitSkillIds(new Set(updating))
    }
  }, [])

  return (
    <InstalledResourceList
      key={JSON.stringify([props.resourceType, props.groupNamespaces ?? null])}
      {...props}
      gitUpdateRevision={gitUpdateRevision}
      updatingGitSkillIds={updatingGitSkillIds}
      updateSharedSkillFromGit={updateSharedSkillFromGit}
    />
  )
}

interface InstalledResourceListProps extends InstalledResourcesProps {
  gitUpdateRevision: number
  updatingGitSkillIds: ReadonlySet<number>
  updateSharedSkillFromGit: (skillId: number) => Promise<boolean>
}

function InstalledResourceList({
  resourceType,
  keyword,
  groupNamespaces,
  groups = [],
  gitUpdateRevision,
  updatingGitSkillIds,
  updateSharedSkillFromGit,
}: InstalledResourceListProps) {
  const router = useRouter()
  const { t } = useTranslation('resource-library')
  const { t: tSettings } = useTranslation('settings')
  const { toast } = useToast()
  const { user } = useUser()
  const [loadedInstalls, setLoadedInstalls] = useState({ scope: '', items: EMPTY_INSTALLS })
  const [skillBindings, setSkillBindings] = useState<SkillBinding[]>([])
  const [configuringSkill, setConfiguringSkill] = useState<UnifiedSkill | null>(null)
  const [updatingDefaultSkillId, setUpdatingDefaultSkillId] = useState<number | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [hasError, setHasError] = useState(false)
  const [selectedListing, setSelectedListing] = useState<ResourceLibraryListing | null>(null)
  const [isDetailOpen, setIsDetailOpen] = useState(false)
  const [apiCallTeam, setApiCallTeam] = useState<Team | null>(null)
  const [pendingRemoval, setPendingRemoval] = useState<InstalledResource | null>(null)
  const [removingInstallId, setRemovingInstallId] = useState<number | null>(null)
  const requestGenerationRef = useRef(0)
  const appliedGitUpdateRevision = useRef(gitUpdateRevision)
  const configureRequestRef = useRef<symbol | null>(null)
  const pendingDefaultChanges = useRef<{ scope: string; skills: Map<number, boolean> } | null>(null)
  const isGroupMode = groupNamespaces !== undefined
  const groupNamespacesKey = Array.from(
    new Set((groupNamespaces || []).map(namespace => namespace.trim()).filter(Boolean))
  ).join('\u0000')
  const scope = JSON.stringify([user?.id, resourceType, isGroupMode, groupNamespacesKey])
  const installs = loadedInstalls.scope === scope ? loadedInstalls.items : EMPTY_INSTALLS

  const loadInstalls = useCallback(async () => {
    const requestGeneration = ++requestGenerationRef.current
    const requestDefaultChanges = { scope, skills: new Map<number, boolean>() }
    pendingDefaultChanges.current = requestDefaultChanges
    setIsLoading(true)
    setHasError(false)
    setLoadedInstalls(current =>
      current.scope === scope ? current : { scope, items: EMPTY_INSTALLS }
    )

    try {
      const selectedGroupNamespaces = groupNamespacesKey ? groupNamespacesKey.split('\u0000') : []
      const [items, bindings] = await Promise.all([
        isGroupMode
          ? selectedGroupNamespaces.length > 0
            ? loadAllInstallPages(
                page =>
                  resourceLibraryApi.listGroupInstallsBatch(selectedGroupNamespaces, {
                    resourceType,
                    page,
                    limit: INSTALLS_PAGE_LIMIT,
                  }),
                (items, page) => {
                  if (requestGeneration !== requestGenerationRef.current) return false
                  if (page === 1) {
                    setLoadedInstalls(current =>
                      current.scope === scope && current.items.length > 0
                        ? current
                        : { scope, items: normalizeInstalls(items, requestDefaultChanges.skills) }
                    )
                  }
                  return true
                }
              )
            : []
          : loadAllInstallPages(page =>
              resourceLibraryApi.listMyInstalls({
                resourceType,
                page,
                limit: INSTALLS_PAGE_LIMIT,
              })
            ),
        !isGroupMode && resourceType === 'skill'
          ? fetchMyDefaultSkillBindings()
          : Promise.resolve([]),
      ])

      if (requestGeneration === requestGenerationRef.current) {
        setLoadedInstalls({ scope, items: normalizeInstalls(items, requestDefaultChanges.skills) })
        if (!isGroupMode) setSkillBindings(bindings)
      }
    } catch {
      if (requestGeneration === requestGenerationRef.current) {
        setHasError(true)
      }
    } finally {
      if (requestGeneration === requestGenerationRef.current) {
        pendingDefaultChanges.current = null
        setIsLoading(false)
      }
    }
  }, [groupNamespacesKey, isGroupMode, resourceType, scope])

  useEffect(() => {
    void loadInstalls()

    return () => {
      requestGenerationRef.current += 1
      configureRequestRef.current = null
    }
  }, [loadInstalls])

  useEffect(() => {
    if (appliedGitUpdateRevision.current === gitUpdateRevision) return
    appliedGitUpdateRevision.current = gitUpdateRevision
    void loadInstalls()
  }, [gitUpdateRevision, loadInstalls])

  const bindingsBySkillId = useMemo(
    () => new Map(skillBindings.map(binding => [binding.skill_ref.skill_id, binding])),
    [skillBindings]
  )

  const filteredInstalls = useMemo(() => {
    const normalizedKeyword = keyword?.trim().toLowerCase() || ''
    return installs.filter(({ listing, skill_author }) =>
      isGroupMode && resourceType === 'skill'
        ? matchesResourceSearch(
            normalizedKeyword,
            listing.name,
            listing.display_name,
            listing.description,
            skill_author,
            listing.feature_tags?.join(' ')
          )
        : matchesKeyword(listing, normalizedKeyword)
    )
  }, [installs, isGroupMode, keyword, resourceType])

  const handleUse = (listing: ResourceLibraryListing) => {
    if (listing.resource_type !== 'agent') return

    const install = installs.find(item => item.listing.id === listing.id)
    const teamId = install?.installed_reference.team_id
    if (typeof teamId === 'number') {
      router.push(buildAgentUseHref(listing, teamId))
    }
  }

  const handleViewDetails = (listing: ResourceLibraryListing) => {
    setSelectedListing(listing)
    setIsDetailOpen(true)
  }

  const handleRemoveAddedResource = async () => {
    if (!pendingRemoval) return

    const install = pendingRemoval
    const isAgent = install.listing.resource_type === 'agent'
    setRemovingInstallId(install.id)

    try {
      if (isAgent) {
        await resourceLibraryApi.uninstallListing(install.listing.id, 'default')
      } else {
        const skillId = install.installed_reference.skill_id ?? install.listing.id
        await removeSkillFromMyDefault(skillId)
        setSkillBindings(current =>
          current.filter(binding => binding.skill_ref.skill_id !== skillId)
        )
      }
      setLoadedInstalls(current =>
        current.scope === scope
          ? { scope, items: current.items.filter(item => item.id !== install.id) }
          : current
      )
      setPendingRemoval(null)
      toast({
        title: t(
          isAgent ? 'messages.remove_added_agent_success' : 'messages.remove_added_skill_success'
        ),
      })
    } catch (error) {
      toast({
        title: t(
          isAgent ? 'messages.remove_added_agent_failed' : 'messages.remove_added_skill_failed'
        ),
        description: error instanceof Error ? error.message : undefined,
        variant: 'destructive',
      })
    } finally {
      setRemovingInstallId(null)
    }
  }

  const handleConfigureAddedSkill = (install: InstalledResource) => {
    const skillId = install.installed_reference.skill_id ?? install.listing.id
    const binding = bindingsBySkillId.get(skillId)
    setConfiguringSkill(buildConfigurableSkill(install, binding))
  }

  const handleConfigureSharedSkill = async (install: InstalledResource) => {
    const request = Symbol()
    configureRequestRef.current = request
    const bindings = await fetchMyDefaultSkillBindings()
    if (configureRequestRef.current !== request) return
    const binding = bindings.find(
      item => item.skill_ref.skill_id === install.installed_reference.skill_id
    )
    if (!binding) {
      void loadInstalls()
      return
    }
    handleBindingChange(binding)
    setConfiguringSkill(buildConfigurableSkill(install, binding))
  }

  const toggleSharedSkillDefault = async (skillId: number, enabled: boolean) => {
    setUpdatingDefaultSkillId(skillId)
    try {
      if (enabled) {
        await addSkillToMyDefault(skillId)
      } else {
        await removeSkillFromMyDefault(skillId)
      }
      if (pendingDefaultChanges.current?.scope === scope) {
        pendingDefaultChanges.current.skills.set(skillId, enabled)
      }
      setLoadedInstalls(current =>
        current.scope === scope
          ? {
              scope,
              items: current.items.map(item =>
                item.installed_reference.skill_id === skillId
                  ? { ...item, inMyDefault: enabled }
                  : item
              ),
            }
          : current
      )
      toast({
        title: tSettings(
          enabled ? 'skills.availability.addSuccess' : 'skills.availability.removeExternalSuccess'
        ),
      })
    } catch (error) {
      toast({
        title: tSettings('skills.availability.updateFailed'),
        description: error instanceof Error ? error.message : undefined,
        variant: 'destructive',
      })
    } finally {
      setUpdatingDefaultSkillId(null)
    }
  }

  const handleBindingChange = (binding: SkillBinding) => {
    setSkillBindings(current => {
      const index = current.findIndex(
        item => item.skill_ref.skill_id === binding.skill_ref.skill_id
      )
      if (index === -1) return [...current, binding]

      return current.map(item =>
        item.skill_ref.skill_id === binding.skill_ref.skill_id ? binding : item
      )
    })
  }

  if ((isLoading || loadedInstalls.scope !== scope) && filteredInstalls.length === 0) {
    return (
      <div
        className={getResourceGridClassName(true)}
        aria-label={t('states.loading')}
        data-testid="installed-resources-loading"
      >
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="h-[180px] rounded-lg" />
        ))}
      </div>
    )
  }

  const retry = hasError ? (
    <div
      className="flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-lg border border-border bg-surface p-6 text-center"
      data-testid="installed-resources-error"
    >
      <p className="text-sm text-text-secondary">{t('states.error')}</p>
      <Button
        type="button"
        variant="outline"
        className="h-11 min-w-[44px]"
        onClick={() => void loadInstalls()}
        data-testid="installed-resources-retry-button"
      >
        <RefreshCw className="h-4 w-4" aria-hidden />
        {t('actions.retry')}
      </Button>
    </div>
  ) : null

  if (filteredInstalls.length === 0) {
    if (retry) return retry
    return (
      <div
        className="flex min-h-[260px] items-center justify-center rounded-lg border border-border bg-surface p-6 text-sm text-text-secondary"
        data-testid="installed-resources-empty"
      >
        {t('states.empty')}
      </div>
    )
  }

  return (
    <>
      <div className={getResourceGridClassName(true)} data-testid="installed-resources-grid">
        {filteredInstalls.map(install => {
          const title = install.listing.display_name || install.listing.name
          const groupSkillId = isGroupMode ? install.installed_reference.skill_id : undefined
          const isRemoving = removingInstallId === install.id
          const apiTeam = resourceType === 'agent' ? buildInstalledAgentTeam(install) : null
          const removalAction = !isGroupMode ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="h-11 w-11 shrink-0 md:h-8 md:w-8"
                  aria-label={t('actions.more')}
                  data-testid={`installed-resource-actions-${resourceType}-${install.id}`}
                >
                  <MoreHorizontal className="h-5 w-5" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {apiTeam && (
                  <DropdownMenuItem
                    onSelect={() => {
                      window.setTimeout(() => setApiCallTeam(apiTeam), 0)
                    }}
                    data-testid={`api-call-installed-agent-${install.id}-button`}
                  >
                    <Plug className="mr-2 h-4 w-4" aria-hidden />
                    {t('common:teams.api_call.action')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  danger
                  onSelect={() => setPendingRemoval(install)}
                  disabled={isRemoving}
                  data-testid={`remove-installed-${resourceType}-${install.id}-button`}
                >
                  <Unlink className="mr-2 h-4 w-4" aria-hidden />
                  {t(
                    resourceType === 'agent'
                      ? 'actions.remove_added_agent'
                      : 'actions.remove_added_skill'
                  )}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null

          const card = (
            <ResourceListingCard
              key={install.id}
              listing={install.listing}
              onInstall={handleUse}
              onViewDetails={handleViewDetails}
              compact={resourceType === 'skill'}
              presentation="management"
              managementHeaderAction={
                groupSkillId !== undefined &&
                install.skill_actions?.can_enable_default &&
                resourceType === 'skill' && (
                  <Switch
                    checked={install.inMyDefault}
                    onCheckedChange={enabled =>
                      void toggleSharedSkillDefault(groupSkillId, enabled)
                    }
                    disabled={updatingDefaultSkillId !== null}
                    aria-label={tSettings(
                      install.inMyDefault
                        ? 'skills.availability.removeFromMyDefault'
                        : 'skills.availability.addToMyDefault'
                    )}
                    title={tSettings('skills.availability.inMyDefault')}
                    data-testid={`${install.inMyDefault ? 'remove' : 'add'}-skill-default-button-${groupSkillId}`}
                  />
                )
              }
              managementFooterAction={
                resourceType === 'skill' && isGroupMode ? (
                  <div className="flex gap-2">
                    <SharedSkillCardActions
                      install={install}
                      name={title}
                      groups={groups}
                      gitUpdating={
                        groupSkillId !== undefined && updatingGitSkillIds.has(groupSkillId)
                      }
                      onUpdateFromGit={updateSharedSkillFromGit}
                      onConfigure={
                        install.inMyDefault ? () => handleConfigureSharedSkill(install) : undefined
                      }
                      onChanged={loadInstalls}
                    >
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-11 min-w-0 flex-1 gap-1.5 text-xs md:h-8"
                        onClick={() => handleViewDetails(install.listing)}
                        aria-label={`${t('actions.details')} ${title}`}
                        data-testid={`view-shared-skill-${install.id}-button`}
                      >
                        <Eye className="h-4 w-4" aria-hidden />
                        {t('actions.details')}
                      </Button>
                    </SharedSkillCardActions>
                  </div>
                ) : resourceType === 'skill' ? (
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-11 min-w-0 flex-1 gap-1.5 text-xs md:h-8"
                      disabled={isRemoving}
                      onClick={() => handleConfigureAddedSkill(install)}
                      aria-label={`${tSettings('skills.autoSettings.configure')} ${title}`}
                      data-testid={`configure-added-skill-${install.id}-button`}
                    >
                      <Settings2 className="h-4 w-4" aria-hidden />
                      {tSettings('skills.autoSettings.configure')}
                    </Button>
                    {removalAction}
                  </div>
                ) : (
                  removalAction
                )
              }
            />
          )
          return isGroupMode && resourceType === 'skill' ? (
            <div key={install.id} data-testid={`skill-library-item-${install.listing_id}`}>
              {card}
            </div>
          ) : (
            card
          )
        })}
      </div>
      {retry}

      <ResourceDetailDrawer
        open={isDetailOpen}
        listing={selectedListing}
        onOpenChange={setIsDetailOpen}
        onInstall={handleUse}
      />

      {resourceType === 'skill' && (
        <AutoEnabledSkillConfigDialog
          open={Boolean(configuringSkill)}
          onOpenChange={open => {
            if (!open) setConfiguringSkill(null)
          }}
          skill={configuringSkill}
          binding={configuringSkill ? bindingsBySkillId.get(configuringSkill.id) : undefined}
          onBindingChange={handleBindingChange}
        />
      )}

      {apiCallTeam && (
        <TeamApiCallButton
          team={apiCallTeam}
          hideTrigger
          open
          onOpenChange={open => {
            if (!open) setApiCallTeam(null)
          }}
        />
      )}

      <AlertDialog
        open={pendingRemoval !== null}
        onOpenChange={open => {
          if (!open && removingInstallId === null) setPendingRemoval(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(
                pendingRemoval?.listing.resource_type === 'agent'
                  ? 'actions.remove_added_agent'
                  : 'actions.remove_added_skill'
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRemoval?.listing.resource_type === 'agent'
                ? t('messages.remove_added_agent_confirm', {
                    agent:
                      pendingRemoval?.listing.display_name || pendingRemoval?.listing.name || '',
                  })
                : t('messages.remove_added_skill_confirm', {
                    skill:
                      pendingRemoval?.listing.display_name || pendingRemoval?.listing.name || '',
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={removingInstallId !== null}
              onClick={() => setPendingRemoval(null)}
              data-testid="cancel-remove-installed-resource-button"
            >
              {t('actions.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-error text-white hover:bg-error/90"
              disabled={removingInstallId !== null}
              onClick={event => {
                event.preventDefault()
                void handleRemoveAddedResource()
              }}
              data-testid={`confirm-remove-installed-${pendingRemoval?.listing.resource_type || resourceType}-button`}
            >
              {t(
                pendingRemoval?.listing.resource_type === 'agent'
                  ? 'actions.remove_added_agent'
                  : 'actions.remove_added_skill'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

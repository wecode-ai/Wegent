// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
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
import { AlertTriangle, Loader2 } from 'lucide-react'
import { createAgentResourceName } from '@wegent/collaboration'

import { botApis } from '@/apis/bots'
import { resourceLibraryApi } from '@/apis/resourceLibrary'
import { useBotSkillOptions } from '@/hooks/useBotSkillOptions'
import {
  Bot,
  Team,
  TaskType,
  type PipelineContextPassing,
  type TeamInputPlaceholder,
} from '@/types/api'
import {
  TeamMode,
  getAllowedAgentsForTeamMode,
  getFilteredBotsForMode,
  AgentType,
  getActualShellType,
} from './team-modes'
import { createTeam, updateTeam } from '../services/teams'
import TeamEditDrawer from './TeamEditDrawer'
import { useTranslation } from '@/hooks/useTranslation'
import { useWritableGroups } from '@/hooks/useWritableGroups'
import { shellApis, UnifiedShell } from '@/apis/shells'
import { BotEditRef } from './BotEdit'
import { useTeamContext } from '@/contexts/TeamContext'
import { filterVisibleSkills } from '@/utils/skillVisibility'

// Import sub-components
import TeamBasicInfoForm from './team-edit/TeamBasicInfoForm'
import TeamModeSelector from './team-edit/TeamModeSelector'
import TeamModeEditor from './team-edit/TeamModeEditor'
import TeamModeChangeDialog from './team-edit/TeamModeChangeDialog'
import SimpleTeamEditForm from './team-edit/SimpleTeamEditForm'
import { useSimpleTeamDraft } from './team-edit/useSimpleTeamDraft'
import { isRetainedPrivateModel, toModelSelectValue } from './team-edit/model-select-utils'
import { useShellModels } from '../hooks/useShellModels'
import { useTeamLeaderBot } from '../hooks/useTeamLeaderBot'
import { useUser } from '@/features/common/UserContext'
import {
  knowledgeBindingIdsToValidate,
  useKnowledgeBindingValidation,
} from '../hooks/useKnowledgeBaseOptions'
import { KnowledgeBindingValidationError } from './knowledge/KnowledgeBaseMultiSelector'
import {
  bindModeRequiresCodingAgent,
  getDefaultSimpleBindMode,
  getModelCategoryTypeForBindMode,
  isCodingAgentShell,
  matchesAutomaticSimpleBindMode,
  resolveSimpleBindMode,
  resolveSimpleExecutorFromBot,
  resolveShellForExecutor,
  shellSupportsPreloadSkills,
  type SimpleExecutorMode,
} from './team-edit/simple-team-edit-utils'
import { buildSimpleBotRequest, buildSimpleTeamRequest } from './team-edit/simple-team-edit-save'
import { normalizeInputPlaceholder } from './team-edit/InputPlaceholderEditor'
import { getAllowedAgentsForBindMode } from '../utils/team-bind-mode-rules'
import { normalizeMcpServers, parseMcpConfig } from '../utils/mcpConfig'
import type { AgentType as McpAgentType } from '../utils/mcpTypeAdapter'
import type { Group } from '@/types/group'
import type { ResourceCreateTarget } from '@/features/resource-library/components/ResourceCreateButton'
import {
  CapabilityScopeSelector,
  type CapabilityPublishTarget,
} from '@/features/resource-library/components/CapabilityScopeSelector'
import { MarketplaceTagSelector } from '@/features/resource-library/components/MarketplaceTagSelector'
import { ExampleConversationsEditor } from '@/features/resource-library/components/ExampleConversationsEditor'
import type { MarketplaceExampleConversation } from '@/features/resource-library/types'
import type { TeamIdentityConfirmation } from '@/apis/team'
import { TeamIdentityConfirmDialog } from './TeamIdentityConfirmDialog'

function updateTeamWithIdentityConfirmation(
  teamId: number,
  teamData: Parameters<typeof updateTeam>[1],
  confirmation?: TeamIdentityConfirmation
) {
  return confirmation ? updateTeam(teamId, teamData, confirmation) : updateTeam(teamId, teamData)
}

interface TeamEditDialogProps {
  open: boolean
  onClose: () => void
  teams: Team[]
  setTeams: React.Dispatch<React.SetStateAction<Team[]>>
  editingTeamId: number | null
  initialTeam?: Team | null
  bots: Bot[]
  setBots: React.Dispatch<React.SetStateAction<Bot[]>>
  toast: ReturnType<typeof import('@/hooks/use-toast').useToast>['toast']
  scope?: 'personal' | 'group' | 'all'
  groupName?: string
  onSaved?: (team: Team) => void | Promise<void>
  createTarget?: ResourceCreateTarget
  writableGroups?: Group[]
  publishAfterCreate?: boolean
  onCreateOptionsChange?: (
    target: ResourceCreateTarget,
    publishAfterCreate: boolean,
    marketplaceTags: string[]
  ) => void
  fixedCreateTargetLabel?: string
}

const SIMPLE_BIND_MODES = new Set<TaskType>(['chat', 'code', 'task', 'video', 'image'])
const DEFAULT_NEW_AGENT_BIND_MODE: TaskType[] = ['chat', 'code', 'task']

function getQuickPhrasePayload(phrases: string[]): string[] {
  return phrases.map(phrase => phrase.trim()).filter(Boolean)
}

function normalizeSimpleBindMode(team: Team): TaskType[] {
  if (team.bind_mode && Array.isArray(team.bind_mode)) {
    const supportedModes = team.bind_mode.filter(mode => SIMPLE_BIND_MODES.has(mode))
    return supportedModes.length > 0 ? supportedModes : getDefaultSimpleBindMode()
  }

  const recommendedMode =
    team.recommended_mode ||
    (team.workflow?.recommended_mode as 'chat' | 'code' | 'both' | undefined)

  if (recommendedMode === 'code') {
    return ['code']
  }

  return getDefaultSimpleBindMode()
}

function getInitialBindMode(team: Team, allowAutomatic: boolean): TaskType[] {
  if (Array.isArray(team.bind_mode)) {
    if (team.bind_mode.length === 0) {
      return allowAutomatic ? [] : normalizeSimpleBindMode(team)
    }
    const hasNonSimpleMode = team.bind_mode.some(mode => !SIMPLE_BIND_MODES.has(mode))
    return hasNonSimpleMode ? team.bind_mode : normalizeSimpleBindMode(team)
  }

  return normalizeSimpleBindMode(team)
}

export default function TeamEditDialog(props: TeamEditDialogProps) {
  const {
    open,
    onClose,
    teams,
    setTeams,
    editingTeamId,
    initialTeam = null,
    bots,
    setBots,
    toast,
    scope = 'personal',
    groupName,
    onSaved,
    createTarget = { scope: 'personal' },
    writableGroups = [],
    publishAfterCreate = false,
    onCreateOptionsChange,
    fixedCreateTargetLabel,
  } = props

  const isEditing = editingTeamId !== null && editingTeamId > 0
  const groupsLoadedByParent = writableGroups.length > 0
  // A fixed creation target renders no scope selector, so group choices are unused.
  const usesFixedCreateTarget = Boolean(fixedCreateTargetLabel) && !isEditing
  const {
    groups: loadedWritableGroups,
    error: loadedWritableGroupsError,
    loading: loadedWritableGroupsLoading,
    reload: reloadWritableGroups,
  } = useWritableGroups(open && !groupsLoadedByParent && !usesFixedCreateTarget)
  const availableWritableGroups = groupsLoadedByParent ? writableGroups : loadedWritableGroups
  const availableWritableGroupsError = groupsLoadedByParent ? null : loadedWritableGroupsError
  const availableWritableGroupsLoading = !groupsLoadedByParent && loadedWritableGroupsLoading

  const { t } = useTranslation()
  const { invalidateTeams } = useTeamContext({ enabled: false })

  // Current editing object (0 means create new)
  const editingTeam: Team | null =
    editingTeamId === 0 ? null : teams.find(t => t.id === editingTeamId) || null

  const formTeam = editingTeam ?? (editingTeamId === 0 ? initialTeam : null) ?? null

  // Form state
  const [name, setName] = useState('')
  const [technicalNameUnlocked, setTechnicalNameUnlocked] = useState(false)
  const [identityConfirmVisible, setIdentityConfirmVisible] = useState(false)
  const [identityConfirmation, setIdentityConfirmation] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [quickPhrases, setQuickPhrases] = useState<string[]>([])
  const [inputPlaceholder, setInputPlaceholder] = useState<TeamInputPlaceholder>({})
  const [mode, setMode] = useState<TeamMode>('solo')
  const [icon, setIcon] = useState<string | null>(null)
  const [requiresWorkspace, setRequiresWorkspace] = useState<boolean | null>(null)

  // Bot selection state
  const [selectedBotKeys, setSelectedBotKeys] = useState<React.Key[]>([])
  const [leaderBotId, setLeaderBotId] = useState<number | null>(null)

  const [saving, setSaving] = useState(false)
  const [creatingPublishTarget, setCreatingPublishTarget] = useState<CapabilityPublishTarget>(
    createTarget.scope === 'group' ? 'team' : 'personal'
  )
  const [creatingGroupNames, setCreatingGroupNames] = useState<string[] | null>(null)
  const [editingPublishTarget, setEditingPublishTarget] =
    useState<CapabilityPublishTarget>('personal')
  const [editingGroupNames, setEditingGroupNames] = useState<string[]>([])
  const [initialEditingGroupNames, setInitialEditingGroupNames] = useState<string[]>([])
  const [editingWasPublished, setEditingWasPublished] = useState(false)
  const [scopeReductionConfirmVisible, setScopeReductionConfirmVisible] = useState(false)
  const [scopeReductionConfirmed, setScopeReductionConfirmed] = useState(false)
  const [marketplaceTags, setMarketplaceTags] = useState<string[]>([])
  const [marketplaceExampleConversations, setMarketplaceExampleConversations] = useState<
    MarketplaceExampleConversation[]
  >([])
  const [agentBindingsLoading, setAgentBindingsLoading] = useState(false)
  const [agentBindingsError, setAgentBindingsError] = useState(false)
  const agentBindingsRequestIdRef = useRef(0)
  const agentBindingsFetchFailedTitle = t('common:teams.bindings_fetch_failed')

  const publishTarget: CapabilityPublishTarget = isEditing
    ? editingPublishTarget
    : creatingPublishTarget
  const retryAgentBindings = useCallback(async () => {
    if (!open || !isEditing || !formTeam?.id) return

    const requestId = ++agentBindingsRequestIdRef.current
    setAgentBindingsLoading(true)
    setAgentBindingsError(false)
    try {
      const bindings = await resourceLibraryApi.getAgentBindings(formTeam.id)
      if (agentBindingsRequestIdRef.current !== requestId) return
      setEditingGroupNames(bindings.group_names)
      setInitialEditingGroupNames(bindings.group_names)
      if (formTeam.publication_status !== 'published') {
        setEditingPublishTarget(bindings.group_names.length > 0 ? 'team' : 'personal')
      }
    } catch {
      if (agentBindingsRequestIdRef.current !== requestId) return
      setAgentBindingsError(true)
      toast({
        variant: 'destructive',
        title: agentBindingsFetchFailedTitle,
      })
    } finally {
      if (agentBindingsRequestIdRef.current === requestId) {
        setAgentBindingsLoading(false)
      }
    }
  }, [
    agentBindingsFetchFailedTitle,
    formTeam?.id,
    formTeam?.publication_status,
    isEditing,
    open,
    toast,
  ])
  const publishGroupNames = useMemo(
    () =>
      isEditing
        ? editingGroupNames
        : (creatingGroupNames ??
          (createTarget.groupNames?.length
            ? createTarget.groupNames
            : createTarget.groupName
              ? [createTarget.groupName]
              : groupName
                ? [groupName]
                : [])),
    [
      createTarget.groupName,
      createTarget.groupNames,
      creatingGroupNames,
      editingGroupNames,
      groupName,
      isEditing,
    ]
  )
  const publishGroupName = publishGroupNames[0]

  // Bot editing related state
  const [editingBotDrawerVisible, setEditingBotDrawerVisible] = useState(false)
  const [editingBotId, setEditingBotId] = useState<number | null>(null)
  const [drawerMode, setDrawerMode] = useState<'edit' | 'prompt'>('edit')
  const [cloningBot, setCloningBot] = useState<Bot | null>(null)

  // Store unsaved team prompts
  const [unsavedPrompts, setUnsavedPrompts] = useState<Record<string, string>>({})

  const handleTechnicalNameEditToggle = () => {
    if (technicalNameUnlocked) {
      setName(formTeam?.name || '')
      setIdentityConfirmVisible(false)
      setIdentityConfirmation('')
    }
    setTechnicalNameUnlocked(value => !value)
  }

  useEffect(() => {
    if (open) return

    setTechnicalNameUnlocked(false)
    setIdentityConfirmVisible(false)
    setIdentityConfirmation('')
    setScopeReductionConfirmVisible(false)
    setScopeReductionConfirmed(false)
  }, [open])

  const handleAfterTeamSave = useCallback(
    async (team: Team) => {
      let publicationFailed = false
      try {
        if (isEditing) {
          if (editingPublishTarget === 'marketplace') {
            if (editingWasPublished) {
              await resourceLibraryApi.updatePublication(team.id, {
                display_name: team.displayName || team.name,
                description: team.description || null,
                tags: marketplaceTags,
                example_conversations: marketplaceExampleConversations.map(item => ({
                  title: item.title.trim(),
                  url: item.url.trim(),
                })),
                version: '1.0.0',
                status: 'published',
              })
            } else {
              await resourceLibraryApi.createListing({
                resource_type: 'agent',
                source_id: team.id,
                display_name: team.displayName || team.name,
                description: team.description || null,
                icon: team.icon || null,
                tags: marketplaceTags,
                example_conversations: marketplaceExampleConversations.map(item => ({
                  title: item.title.trim(),
                  url: item.url.trim(),
                })),
                version: '1.0.0',
                manifest_options: {},
              })
            }
          } else if (editingPublishTarget === 'team') {
            await resourceLibraryApi.syncAgentBindings(team.id, {
              group_names: editingGroupNames,
            })
            if (editingWasPublished) {
              await resourceLibraryApi.archiveListing(team.id)
            }
          } else {
            await resourceLibraryApi.syncAgentBindings(team.id, {
              group_names: [],
            })
            if (editingWasPublished) {
              await resourceLibraryApi.archiveListing(team.id)
            }
          }
        } else if (publishTarget === 'marketplace') {
          await resourceLibraryApi.createListing({
            resource_type: 'agent',
            source_id: team.id,
            display_name: team.displayName || team.name,
            description: team.description || null,
            icon: team.icon || null,
            tags: marketplaceTags,
            example_conversations: marketplaceExampleConversations.map(item => ({
              title: item.title.trim(),
              url: item.url.trim(),
            })),
            version: '1.0.0',
            manifest_options: {},
          })
        } else if (publishTarget === 'team') {
          await resourceLibraryApi.syncAgentBindings(team.id, {
            group_names: publishGroupNames,
          })
        }
      } catch (error) {
        console.error('Failed to update Agent publication after save:', error)
        publicationFailed = true
      }

      await onSaved?.(team)
      if (publicationFailed) {
        toast({
          variant: 'destructive',
          title: t('resource-library:messages.agent_saved_publication_failed'),
        })
      }

      invalidateTeams()
      setUnsavedPrompts({})
      onClose()
    },
    [
      editingGroupNames,
      editingPublishTarget,
      editingWasPublished,
      isEditing,
      marketplaceExampleConversations,
      marketplaceTags,
      onClose,
      onSaved,
      publishGroupNames,
      publishTarget,
      invalidateTeams,
      t,
      toast,
    ]
  )

  // Store requireConfirmation settings for pipeline mode (botId -> boolean)
  const [requireConfirmationMap, setRequireConfirmationMap] = useState<Record<number, boolean>>({})
  const [contextPassingMap, setContextPassingMap] = useState<
    Record<number, PipelineContextPassing>
  >({})

  // Mode change confirmation dialog state
  const [modeChangeDialogVisible, setModeChangeDialogVisible] = useState(false)
  const [pendingMode, setPendingMode] = useState<TeamMode | null>(null)

  // Shells data for resolving custom shell runtime types
  const [shells, setShells] = useState<UnifiedShell[]>([])
  const [loadingShells, setLoadingShells] = useState(true)

  // Simplified editor state
  const {
    draft: {
      bindMode,
      simpleExecutorMode,
      simpleCodingRuntime,
      simpleCustomShellName,
      simpleBotName,
      simpleModelName,
      simpleModelId,
      simpleModelType,
      simpleModelNamespace,
      simplePrompt,
      simpleInheritBaseCapabilities,
      simpleSelectedSkills,
      simpleSelectedSkillRefs,
      simplePreloadSkills,
      simpleDefaultKnowledgeBaseRefs,
      simpleMcpConfig,
    },
    setField: setSimpleField,
    setBindMode,
    initializeBotFields,
    initializeNewDraft,
    normalizeExecutor,
  } = useSimpleTeamDraft()

  // Ref for BotEdit in solo mode
  const botEditRef = useRef<BotEditRef | null>(null)
  const formSessionRef = useRef<{
    formTeamId: number | null
    sourceTeam: Team | null
    pendingBotId: number | null
  } | null>(null)

  // Load shells data on mount
  useEffect(() => {
    if (!open) return
    let active = true
    setLoadingShells(true)
    const fetchShells = async () => {
      try {
        const response = await shellApis.getUnifiedShells(scope, groupName)
        if (active) setShells(response.data || [])
      } catch (error) {
        console.error('Failed to fetch shells:', error)
      } finally {
        if (active) setLoadingShells(false)
      }
    }
    void fetchShells()
    return () => {
      active = false
    }
  }, [open, scope, groupName])

  // Filter bots based on current mode
  const filteredBots = useMemo(() => {
    return getFilteredBotsForMode(bots, mode, shells)
  }, [bots, mode, shells])

  // Get allowed agents for current mode
  const allowedAgentsForMode = useMemo((): AgentType[] | undefined => {
    return getAllowedAgentsForTeamMode(mode)
  }, [mode])

  const effectiveAllowedAgents = useMemo(
    () => getAllowedAgentsForBindMode(bindMode, allowedAgentsForMode),
    [bindMode, allowedAgentsForMode]
  )

  const teamPromptMap = useMemo(() => {
    const map = new Map<number, boolean>()
    if (editingTeam) {
      editingTeam.bots.forEach(bot => {
        map.set(bot.bot_id, !!bot.bot_prompt?.trim())
      })
    }
    Object.entries(unsavedPrompts).forEach(([key, value]) => {
      const id = Number(key.replace('prompt-', ''))
      if (!Number.isNaN(id)) {
        map.set(id, !!value?.trim())
      }
    })
    return map
  }, [editingTeam, unsavedPrompts])

  const useSimpleEditor = mode === 'solo'
  const {
    bot: scopedLeaderBot,
    pending: leaderBotPending,
    failed: leaderBotFailed,
    reload: reloadLeaderBot,
  } = useTeamLeaderBot(formTeam, bots, open && isEditing && useSimpleEditor)
  const { user } = useUser()
  const creationNamespace = scope === 'group' && groupName ? groupName : undefined
  const sourceBotNamespace = isEditing ? scopedLeaderBot?.namespace : creationNamespace
  const knowledgeScope = sourceBotNamespace
    ? sourceBotNamespace === 'default'
      ? 'personal'
      : 'group'
    : scope
  const knowledgeGroupName = sourceBotNamespace ?? groupName
  const bindingGroup = knowledgeScope === 'group' ? knowledgeGroupName : undefined
  const knowledgeBinding = useKnowledgeBindingValidation(
    knowledgeBindingIdsToValidate(
      simpleDefaultKnowledgeBaseRefs,
      user?.id,
      isEditing ? scopedLeaderBot : undefined
    ),
    open && useSimpleEditor ? user?.id : undefined,
    bindingGroup,
    knowledgeScope === 'group' && !bindingGroup
  )

  const selectedSimpleShell = useMemo(
    () =>
      resolveShellForExecutor(
        shells,
        simpleExecutorMode,
        simpleCustomShellName,
        simpleCodingRuntime
      ),
    [shells, simpleCodingRuntime, simpleCustomShellName, simpleExecutorMode]
  )
  const effectiveSimpleBindMode = useMemo(
    () => resolveSimpleBindMode(bindMode, simpleExecutorMode, selectedSimpleShell),
    [bindMode, selectedSimpleShell, simpleExecutorMode]
  )

  const simpleMcpAgentType = useMemo<McpAgentType | undefined>(() => {
    const shellType = selectedSimpleShell?.shellType || selectedSimpleShell?.name
    return shellType === 'Codex' || shellType === 'ClaudeCode' || shellType === 'Agno'
      ? shellType
      : undefined
  }, [selectedSimpleShell])
  const simpleSupportsPreloadSkills = useMemo(() => {
    return shellSupportsPreloadSkills(selectedSimpleShell)
  }, [selectedSimpleShell])

  const modelLoadingFailedTitle = t('common:bot.errors.fetch_models_failed')
  const handleModelLoadError = useCallback(() => {
    toast({ variant: 'destructive', title: modelLoadingFailedTitle })
  }, [modelLoadingFailedTitle, toast])
  const {
    models: simpleModels,
    isLoading: simpleLoadingModels,
    hasLoaded: simpleModelsLoaded,
    shellChanged: simpleModelShellChanged,
  } = useShellModels({
    enabled: open && useSimpleEditor,
    shellName: selectedSimpleShell?.name,
    scope,
    groupName,
    category: getModelCategoryTypeForBindMode(bindMode),
    onError: handleModelLoadError,
  })
  const simpleModelIsCompatible =
    isRetainedPrivateModel(
      scopedLeaderBot,
      simpleModelName,
      simpleModelType,
      simpleModelNamespace,
      selectedSimpleShell?.name
    ) ||
    simpleModels.some(
      model =>
        toModelSelectValue(model.name, model.type, model.namespace || 'default') ===
        toModelSelectValue(
          simpleModelName,
          simpleModelType || 'public',
          simpleModelNamespace || 'default'
        )
    )

  useEffect(() => {
    if (
      simpleModelsLoaded &&
      simpleModelShellChanged &&
      simpleModelName &&
      !simpleModelIsCompatible
    ) {
      setSimpleField('simpleModelName', '', { userEdited: false })
      setSimpleField('simpleModelType', undefined, { userEdited: false })
      setSimpleField('simpleModelNamespace', undefined, { userEdited: false })
      setSimpleField('simpleModelId', null, { userEdited: false })
    }
  }, [
    setSimpleField,
    simpleModelsLoaded,
    simpleModelShellChanged,
    simpleModelName,
    simpleModelIsCompatible,
  ])

  // Team drafts belong to the editing session, not the Bot catalog.
  useEffect(() => {
    if (!open) {
      formSessionRef.current = null
      return
    }

    const formTeamId = formTeam?.id ?? null
    if (formSessionRef.current?.formTeamId === formTeamId) return

    const leaderBot = formTeam?.bots.find(bot => bot.role === 'leader') || formTeam?.bots[0]
    const fullLeaderBot = scopedLeaderBot || bots.find(bot => bot.id === leaderBot?.bot_id)
    formSessionRef.current = {
      formTeamId,
      sourceTeam: formTeam,
      pendingBotId: fullLeaderBot ? null : (leaderBot?.bot_id ?? null),
    }

    if (formTeam) {
      setTechnicalNameUnlocked(false)
      setIdentityConfirmVisible(false)
      setIdentityConfirmation('')
      const currentNamespace = formTeam.namespace || 'default'
      const isPublished = formTeam.publication_status === 'published'
      setEditingWasPublished(isPublished)
      setEditingPublishTarget(
        isPublished ? 'marketplace' : currentNamespace === 'default' ? 'personal' : 'team'
      )
      setEditingGroupNames(currentNamespace === 'default' ? [] : [currentNamespace])
      setInitialEditingGroupNames(currentNamespace === 'default' ? [] : [currentNamespace])
      setName(formTeam.name)
      setDisplayName(formTeam.displayName || formTeam.name)
      setDescription(formTeam.description || '')
      setQuickPhrases(formTeam.quick_phrases || [])
      setInputPlaceholder(formTeam.inputPlaceholder || {})
      setIcon(formTeam.icon || null)
      const m = (formTeam.workflow?.mode as TeamMode) || 'solo'
      setMode(m)
      const ids = formTeam.bots.map(b => String(b.bot_id))
      setSelectedBotKeys(ids)
      setLeaderBotId(leaderBot?.bot_id ?? null)
      const executor = resolveSimpleExecutorFromBot(fullLeaderBot)
      const initialBindMode = getInitialBindMode(formTeam, m === 'solo')
      const usesAutomaticBindMode =
        m === 'solo' &&
        matchesAutomaticSimpleBindMode(initialBindMode, executor.mode, {
          shellType: fullLeaderBot?.shell_type || '',
        })
      initializeBotFields(fullLeaderBot, usesAutomaticBindMode ? [] : initialBindMode)
      // Initialize requireConfirmationMap from existing team data
      const confirmMap: Record<number, boolean> = {}
      const passingMap: Record<number, PipelineContextPassing> = {}
      formTeam.bots.forEach(b => {
        if (b.requireConfirmation) {
          confirmMap[b.bot_id] = true
        }
        if (b.contextPassing && b.contextPassing !== 'none') {
          passingMap[b.bot_id] = b.contextPassing
        }
      })
      setRequireConfirmationMap(confirmMap)
      setContextPassingMap(passingMap)
      // Initialize requiresWorkspace from existing team data
      // Default to true for legacy data that doesn't have this field
      setRequiresWorkspace(formTeam.requires_workspace ?? true)
    } else {
      setTechnicalNameUnlocked(true)
      setIdentityConfirmVisible(false)
      setIdentityConfirmation('')
      setCreatingGroupNames(null)
      setCreatingPublishTarget(
        publishAfterCreate
          ? 'marketplace'
          : createTarget.scope === 'group' || scope === 'group'
            ? 'team'
            : 'personal'
      )
      setEditingWasPublished(false)
      setEditingPublishTarget('personal')
      setEditingGroupNames([])
      setInitialEditingGroupNames([])
      setMarketplaceTags([])
      setMarketplaceExampleConversations([])
      setInputPlaceholder({})
      setName(createAgentResourceName())
      setDisplayName('')
      setDescription('')
      setQuickPhrases([])
      setIcon(null)
      setMode('solo')
      setSelectedBotKeys([])
      setLeaderBotId(null)
      setRequireConfirmationMap({})
      setContextPassingMap({})
      initializeNewDraft(DEFAULT_NEW_AGENT_BIND_MODE)
      // Default to true for new teams (requires workspace by default)
      setRequiresWorkspace(true)
    }
    setUnsavedPrompts({})
  }, [
    bots,
    createTarget.scope,
    formTeam,
    initializeBotFields,
    initializeNewDraft,
    open,
    publishAfterCreate,
    scopedLeaderBot,
    scope,
  ])

  // A late catalog response may hydrate Bot fields once, without resetting the Team draft.
  useEffect(() => {
    const session = formSessionRef.current
    if (!open || !session?.pendingBotId) return
    const bot = scopedLeaderBot || bots.find(candidate => candidate.id === session.pendingBotId)
    if (!bot) return
    session.pendingBotId = null
    const sourceTeam = session.sourceTeam
    if (!sourceTeam) return
    const isSolo = (sourceTeam.workflow?.mode || 'solo') === 'solo'
    const initialBindMode = getInitialBindMode(sourceTeam, isSolo)
    const executor = resolveSimpleExecutorFromBot(bot)
    const usesAutomaticBindMode =
      isSolo &&
      matchesAutomaticSimpleBindMode(initialBindMode, executor.mode, {
        shellType: bot.shell_type,
      })
    initializeBotFields(bot, usesAutomaticBindMode ? [] : initialBindMode, { preserveEdited: true })
  }, [bots, formTeam, initializeBotFields, open, scopedLeaderBot])

  useEffect(() => {
    if (!open || !isEditing || !formTeam?.id) {
      setAgentBindingsLoading(false)
      setAgentBindingsError(false)
      return
    }

    void retryAgentBindings()

    return () => {
      // Invalidate initial loads and retries belonging to the closed session.
      agentBindingsRequestIdRef.current += 1
    }
  }, [formTeam?.id, isEditing, open, retryAgentBindings])

  useEffect(() => {
    if (!open || !isEditing || !formTeam?.id) return
    let active = true
    resourceLibraryApi
      .getPublication(formTeam.id)
      .then(listing => {
        if (active) {
          setMarketplaceTags(listing.tags)
          setMarketplaceExampleConversations(listing.example_conversations || [])
        }
      })
      .catch(() => {
        if (active) {
          setMarketplaceTags([])
          setMarketplaceExampleConversations([])
        }
      })
    return () => {
      active = false
    }
  }, [formTeam?.id, isEditing, open])

  useEffect(() => {
    if (!useSimpleEditor) return

    normalizeExecutor(shells)
  }, [
    bindMode,
    normalizeExecutor,
    shells,
    simpleCodingRuntime,
    simpleCustomShellName,
    simpleExecutorMode,
    useSimpleEditor,
  ])

  const {
    skills: simpleAllSkills,
    loading: simpleLoadingSkills,
    error: simpleSkillsError,
    reload: reloadSimpleSkills,
  } = useBotSkillOptions(
    {
      botId: isEditing
        ? (formTeam?.bots.find(bot => bot.role === 'leader')?.bot_id ?? formTeam?.bots[0]?.bot_id)
        : undefined,
      namespace: (scope === 'group' ? groupName : undefined) || 'default',
      targetGroupNames: publishTarget === 'team' ? publishGroupNames : [],
    },
    open && useSimpleEditor
  )
  const simpleAvailableSkills = useMemo(
    () => filterVisibleSkills(simpleAllSkills),
    [simpleAllSkills]
  )

  // Check if mode change needs confirmation
  const needsModeChangeConfirmation = useCallback(() => {
    const hasSelectedBots = selectedBotKeys.length > 0 || leaderBotId !== null
    const hasUnsavedPrompts = Object.values(unsavedPrompts).some(
      value => (value ?? '').trim().length > 0
    )
    const hasExistingPrompts =
      formTeam?.bots.some(bot => bot.bot_prompt && bot.bot_prompt.trim().length > 0) ?? false

    return hasSelectedBots || hasUnsavedPrompts || hasExistingPrompts
  }, [selectedBotKeys, leaderBotId, unsavedPrompts, formTeam])

  // Execute mode change with reset
  const executeModeChange = useCallback(
    (newMode: TeamMode) => {
      if (formSessionRef.current) formSessionRef.current.pendingBotId = null
      setMode(newMode)
      if (newMode !== 'solo') {
        setBindMode(current => (current.length > 0 ? current : DEFAULT_NEW_AGENT_BIND_MODE))
      }
      setSelectedBotKeys([])
      setLeaderBotId(null)
      setUnsavedPrompts({})
      setRequireConfirmationMap({})
      setContextPassingMap({})
    },
    [setBindMode]
  )

  // Change Mode with confirmation
  const handleModeChange = (newMode: TeamMode) => {
    if (newMode === mode) return

    if (needsModeChangeConfirmation()) {
      setPendingMode(newMode)
      setModeChangeDialogVisible(true)
    } else {
      executeModeChange(newMode)
    }
  }

  const handleConfirmModeChange = () => {
    if (pendingMode) {
      executeModeChange(pendingMode)
    }
    setModeChangeDialogVisible(false)
    setPendingMode(null)
  }

  const handleCancelModeChange = () => {
    setModeChangeDialogVisible(false)
    setPendingMode(null)
  }

  const handleSimpleBindModeChange = (nextBindMode: TaskType[]) => {
    const currentEffectiveBindMode = resolveSimpleBindMode(
      bindMode,
      simpleExecutorMode,
      selectedSimpleShell
    )
    const nextEffectiveBindMode = resolveSimpleBindMode(
      nextBindMode,
      simpleExecutorMode,
      selectedSimpleShell
    )
    if (
      getModelCategoryTypeForBindMode(currentEffectiveBindMode) !==
      getModelCategoryTypeForBindMode(nextEffectiveBindMode)
    ) {
      setSimpleField('simpleModelName', '')
      setSimpleField('simpleModelType', undefined)
      setSimpleField('simpleModelNamespace', undefined)
      setSimpleField('simpleModelId', null)
    }
    setBindMode(nextBindMode)
  }

  const handleSimpleExecutorModeChange = (nextMode: SimpleExecutorMode) => {
    if (nextMode === 'simple' && bindMode.some(item => item === 'code' || item === 'task')) {
      handleSimpleBindModeChange(['chat'])
    } else if (
      nextMode === 'complex' &&
      simpleExecutorMode === 'simple' &&
      bindMode.length === 1 &&
      bindMode[0] === 'chat'
    ) {
      handleSimpleBindModeChange(DEFAULT_NEW_AGENT_BIND_MODE)
    }
    setSimpleField('simpleExecutorMode', nextMode)
  }

  const isDifyLeader = useMemo(() => {
    if (leaderBotId === null) return false
    const leader = filteredBots.find((b: Bot) => b.id === leaderBotId)
    return leader?.shell_type === 'Dify'
  }, [leaderBotId, filteredBots])

  // Build shell map for looking up actual shell types
  const shellMap = useMemo(() => {
    const map = new Map<string, UnifiedShell>()
    shells.forEach(shell => map.set(shell.name, shell))
    return map
  }, [shells])

  // Leader change handler
  const onLeaderChange = (botId: number) => {
    // If new Leader is in selected members, remove it first
    if (selectedBotKeys.some(k => Number(k) === botId)) {
      setSelectedBotKeys(prev => prev.filter(k => Number(k) !== botId))
    }

    const newLeader = filteredBots.find((b: Bot) => b.id === botId)

    // Dify Leader does not support members
    if (newLeader?.shell_type === 'Dify') {
      setSelectedBotKeys([])
      setLeaderBotId(botId)
      return
    }

    setLeaderBotId(botId)
  }

  const handleEditBot = useCallback((botId: number) => {
    setDrawerMode('edit')
    setCloningBot(null)
    setEditingBotId(botId)
    setEditingBotDrawerVisible(true)
  }, [])

  const handleCreateBot = useCallback(() => {
    setDrawerMode('edit')
    setCloningBot(null)
    setEditingBotId(0)
    setEditingBotDrawerVisible(true)
  }, [])

  const handleCloneBot = useCallback(
    (botId: number) => {
      const botToClone = filteredBots.find((b: Bot) => b.id === botId)
      if (!botToClone) return
      setDrawerMode('edit')
      setCloningBot(botToClone)
      setEditingBotId(0)
      setEditingBotDrawerVisible(true)
    },
    [filteredBots]
  )

  const handleOpenPromptDrawer = useCallback(() => {
    setDrawerMode('prompt')
    setEditingBotDrawerVisible(true)
  }, [])

  const handleTeamUpdate = (updatedTeam: Team) => {
    setTeams(prev => prev.map(t => (t.id === updatedTeam.id ? updatedTeam : t)))
  }

  const handleSimpleSave = async (confirmation?: TeamIdentityConfirmation) => {
    if (simpleModelName && (!simpleModelsLoaded || !simpleModelIsCompatible)) {
      toast({
        variant: 'destructive',
        title: t('common:bot.errors.model_not_available_for_shell'),
      })
      return
    }

    const selectedShell = resolveShellForExecutor(
      shells,
      simpleExecutorMode,
      simpleCustomShellName,
      simpleCodingRuntime
    )
    if (!selectedShell) {
      toast({
        variant: 'destructive',
        title: t('settings:team.simple.executor.required'),
      })
      return
    }

    const resolvedBindMode = resolveSimpleBindMode(bindMode, simpleExecutorMode, selectedShell)

    if (bindModeRequiresCodingAgent(resolvedBindMode) && !isCodingAgentShell(selectedShell)) {
      toast({
        variant: 'destructive',
        title: t('settings:team.simple.executor.requires_coding_agent_hint'),
      })
      return
    }

    const namespace = creationNamespace
    const teamNamespace = isEditing && editingPublishTarget === 'personal' ? 'default' : namespace
    const existingLeaderBotId =
      formTeam?.bots.find(bot => bot.role === 'leader')?.bot_id ?? formTeam?.bots[0]?.bot_id
    let parsedMcpServers: Record<string, unknown> = {}

    if (simpleMcpConfig.trim()) {
      try {
        parsedMcpServers = normalizeMcpServers(parseMcpConfig(simpleMcpConfig), simpleMcpAgentType)
      } catch {
        toast({
          variant: 'destructive',
          title: t('common:bot.errors.mcp_config_json'),
        })
        return
      }
    }

    const botRequest = {
      ...buildSimpleBotRequest(
        {
          name: simpleBotName,
          shellName: selectedShell.name,
          modelName: simpleModelName,
          modelId: simpleModelId,
          modelType: simpleModelType,
          modelNamespace: simpleModelNamespace,
          prompt: simplePrompt,
          inheritBaseCapabilities: simpleInheritBaseCapabilities,
          selectedSkills: simpleSelectedSkills,
          selectedSkillRefs: simpleSelectedSkillRefs,
          preloadSkills: simpleSupportsPreloadSkills ? simplePreloadSkills : [],
          availableSkills: simpleAllSkills,
          defaultKnowledgeBaseRefs: simpleDefaultKnowledgeBaseRefs,
          mcpServers: parsedMcpServers,
        },
        name,
        scope,
        groupName
      ),
      target_group_names: publishTarget === 'team' ? publishGroupNames : [],
      namespace,
      team_id: editingTeamId ?? undefined,
    }
    const trimmedDisplayName = displayName.trim()
    const displayNamePayload = trimmedDisplayName || (formTeam?.displayName ? null : undefined)

    setSaving(true)
    try {
      const savedBot =
        existingLeaderBotId && editingTeamId && editingTeamId > 0
          ? await botApis.updateBot(existingLeaderBotId, botRequest)
          : await botApis.createBot(botRequest)

      setBots(prev => {
        const exists = prev.some(bot => bot.id === savedBot.id)
        return exists
          ? prev.map(bot => (bot.id === savedBot.id ? savedBot : bot))
          : [savedBot, ...prev]
      })

      const teamRequest = buildSimpleTeamRequest(
        {
          name,
          displayName,
          description,
          quickPhrases,
          inputPlaceholder,
          bindMode: resolvedBindMode,
          icon,
          requiresWorkspace,
          namespace: teamNamespace,
        },
        savedBot.id
      )
      teamRequest.displayName = displayNamePayload

      const savedTeam =
        editingTeam && editingTeamId && editingTeamId > 0
          ? await updateTeamWithIdentityConfirmation(editingTeamId, teamRequest, confirmation)
          : await createTeam(teamRequest)
      setTeams(prev => {
        const exists = prev.some(team => team.id === savedTeam.id)
        return exists
          ? prev.map(team => (team.id === savedTeam.id ? savedTeam : team))
          : [savedTeam, ...prev]
      })

      await handleAfterTeamSave(savedTeam)
    } catch (error) {
      toast({
        variant: 'destructive',
        title:
          (error as Error)?.message ||
          (editingTeam ? t('common:teams.edit_failed') : t('common:teams.create_failed')),
      })
    } finally {
      setSaving(false)
    }
  }

  // Save handler
  const handleSave = async ({
    identityConfirmed = false,
    publicationReductionConfirmed = false,
  }: {
    identityConfirmed?: boolean
    publicationReductionConfirmed?: boolean
  } = {}) => {
    if (useSimpleEditor && (leaderBotPending || knowledgeBinding.blocksSave)) return
    if (!name.trim()) {
      toast({
        variant: 'destructive',
        title: t('common:team.name_required'),
      })
      return
    }
    if (useSimpleEditor && !displayName.trim()) {
      toast({
        variant: 'destructive',
        title: t('settings:team.simple.name_required'),
      })
      return
    }

    // The simplified editor resolves an empty selection from the executor.
    if (!useSimpleEditor && bindMode.length === 0) {
      toast({
        variant: 'destructive',
        title: t('team.bind_mode_required'),
      })
      return
    }

    if (publishTarget === 'team' && publishGroupNames.length === 0) {
      toast({
        variant: 'destructive',
        title: t('resource-library:new_capability.select_group'),
      })
      return
    }
    // Editing keeps the entity's own namespace, so a failed group refresh must
    // not block unrelated edits; only new team targets need the fresh list.
    // Editing keeps the entity's own namespace, so a failed group refresh must
    // not block unrelated edits; only new team targets need the fresh list.
    if (!isEditing && publishTarget === 'team' && availableWritableGroupsError) {
      toast({
        variant: 'destructive',
        title: t('resource-library:messages.groups_load_failed'),
      })
      return
    }
    if (publishTarget === 'marketplace' && marketplaceTags.length === 0) {
      toast({
        variant: 'destructive',
        title: t('resource-library:marketplace_tags.required'),
      })
      return
    }
    if (
      publishTarget === 'marketplace' &&
      marketplaceExampleConversations.some(item => !item.title.trim() || !item.url.trim())
    ) {
      return
    }

    const nextGroupNames = editingPublishTarget === 'team' ? editingGroupNames : []
    const removesTeamAccess =
      isEditing && initialEditingGroupNames.some(groupName => !nextGroupNames.includes(groupName))
    if (removesTeamAccess && !publicationReductionConfirmed && !scopeReductionConfirmed) {
      setScopeReductionConfirmVisible(true)
      return
    }

    const requestedNamespace =
      isEditing && editingPublishTarget === 'personal'
        ? 'default'
        : scope === 'group' && groupName
          ? groupName
          : formTeam?.namespace || 'default'
    const identityChanged =
      Boolean(formTeam) &&
      (name.trim() !== formTeam?.name || requestedNamespace !== (formTeam?.namespace || 'default'))

    if (identityChanged && !identityConfirmed) {
      setIdentityConfirmation('')
      setIdentityConfirmVisible(true)
      return
    }

    const confirmedIdentity: TeamIdentityConfirmation | undefined =
      identityChanged && formTeam
        ? {
            forceIdentityChange: true,
            confirmName: formTeam.name,
          }
        : undefined

    if (useSimpleEditor) {
      await handleSimpleSave(confirmedIdentity)
      return
    }

    const trimmedDisplayName = displayName.trim()
    const displayNamePayload = trimmedDisplayName || (formTeam?.displayName ? null : undefined)
    const quickPhrasePayload = getQuickPhrasePayload(quickPhrases)
    const inputPlaceholderPayload = normalizeInputPlaceholder(inputPlaceholder)

    if (leaderBotId == null) {
      toast({
        variant: 'destructive',
        title: t('common:team.leader_required'),
      })
      return
    }

    const selectedIds = selectedBotKeys.map(k => Number(k))
    const allBotIds: number[] = []

    if (leaderBotId !== null) {
      allBotIds.push(leaderBotId)
    }

    if (!isDifyLeader) {
      selectedIds.forEach(id => {
        if (id !== leaderBotId) {
          allBotIds.push(id)
        }
      })
    }

    if (mode !== 'pipeline' && allBotIds.length > 1) {
      const botsById = new Map(bots.map(bot => [bot.id, bot]))
      const leader = botsById.get(leaderBotId)
      const leaderShell = leader && getActualShellType(leader.shell_type, shellMap).toLowerCase()
      const conflicts = allBotIds.flatMap(id => {
        const bot = botsById.get(id)
        if (!leaderShell || !bot?.shell_type) return []
        const shell = getActualShellType(bot.shell_type, shellMap)
        return shell.toLowerCase() === leaderShell ? [] : [`${bot.name} (${shell})`]
      })
      if (conflicts.length > 0) {
        toast({
          variant: 'destructive',
          title: t('common:team.member_shell_mismatch', { members: conflicts.join(', ') }),
        })
        return
      }
    }

    const finalPipelineBotId = mode === 'pipeline' ? allBotIds[allBotIds.length - 1] : null

    const botsData = allBotIds.map(id => {
      const existingBot = formTeam?.bots.find(b => b.bot_id === id)
      const unsavedPrompt = unsavedPrompts[`prompt-${id}`]
      const isFinalPipelineBot = id === finalPipelineBotId

      return {
        bot_id: id,
        bot_prompt: unsavedPrompt || existingBot?.bot_prompt || '',
        role: id === leaderBotId ? 'leader' : undefined,
        // Include requireConfirmation for pipeline mode
        requireConfirmation:
          mode === 'pipeline'
            ? !isFinalPipelineBot && (requireConfirmationMap[id] || false)
            : undefined,
        contextPassing:
          mode === 'pipeline'
            ? isFinalPipelineBot
              ? 'none'
              : contextPassingMap[id] || 'none'
            : undefined,
      }
    })

    const workflow = { mode, leader_bot_id: leaderBotId }

    setSaving(true)
    try {
      const savedTeam =
        editingTeam && editingTeamId && editingTeamId > 0
          ? await updateTeamWithIdentityConfirmation(
              editingTeamId,
              {
                name: name.trim(),
                displayName: displayNamePayload,
                description: description.trim() || undefined,
                workflow,
                bind_mode: bindMode,
                bots: botsData,
                quick_phrases: quickPhrasePayload,
                inputPlaceholder: inputPlaceholderPayload,
                namespace:
                  isEditing && editingPublishTarget === 'personal'
                    ? 'default'
                    : scope === 'group' && groupName
                      ? groupName
                      : undefined,
                icon: icon || undefined,
                requires_workspace: requiresWorkspace ?? undefined,
              },
              confirmedIdentity
            )
          : await createTeam({
              name: name.trim(),
              displayName: displayNamePayload,
              description: description.trim() || undefined,
              workflow,
              bind_mode: bindMode,
              bots: botsData,
              quick_phrases: quickPhrasePayload,
              inputPlaceholder: inputPlaceholderPayload,
              namespace: scope === 'group' && groupName ? groupName : undefined,
              icon: icon || undefined,
              requires_workspace: requiresWorkspace ?? undefined,
            })
      setTeams(prev => {
        const exists = prev.some(team => team.id === savedTeam.id)
        return exists
          ? prev.map(team => (team.id === savedTeam.id ? savedTeam : team))
          : [savedTeam, ...prev]
      })
      await handleAfterTeamSave(savedTeam)
    } catch (error) {
      toast({
        variant: 'destructive',
        title:
          (error as Error)?.message ||
          (editingTeam ? t('common:teams.edit_failed') : t('common:teams.create_failed')),
      })
    } finally {
      setSaving(false)
    }
  }

  const leaderOptions = useMemo(() => filteredBots, [filteredBots])

  const handlePublishTargetChange = (
    target: CapabilityPublishTarget,
    selectedGroup?: string,
    selectedGroups?: string[]
  ) => {
    const nextGroupNames = Array.from(
      new Set(selectedGroups || (selectedGroup ? [selectedGroup] : []))
    )
    if (isEditing) {
      setScopeReductionConfirmed(false)
      setEditingPublishTarget(target)
      if (target === 'team') {
        setEditingGroupNames(
          nextGroupNames.length > 0 || publishTarget === 'team'
            ? nextGroupNames
            : editingGroupNames.length > 0
              ? editingGroupNames
              : availableWritableGroups[0]?.name
                ? [availableWritableGroups[0].name]
                : []
        )
      }
      return
    }
    setCreatingPublishTarget(target)
    if (target === 'team') {
      const resolvedGroupNames =
        nextGroupNames.length > 0 || publishTarget === 'team'
          ? nextGroupNames
          : availableWritableGroups[0]?.name
            ? [availableWritableGroups[0].name]
            : []
      setCreatingGroupNames(resolvedGroupNames)
      onCreateOptionsChange?.(
        {
          scope: 'group',
          groupName: resolvedGroupNames[0],
          groupNames: resolvedGroupNames,
        },
        false,
        marketplaceTags
      )
      return
    }
    setCreatingGroupNames(null)
    onCreateOptionsChange?.({ scope: 'personal' }, target === 'marketplace', marketplaceTags)
  }

  const handleMarketplaceTagsChange = (tags: string[]) => {
    setMarketplaceTags(tags)
    if (!isEditing) {
      onCreateOptionsChange?.({ scope: 'personal' }, publishTarget === 'marketplace', tags)
    }
  }

  const handleMarketplaceExampleConversationsChange = (
    examples: MarketplaceExampleConversation[]
  ) => {
    setMarketplaceExampleConversations(examples)
  }

  const collaborationModeSelector = (
    <TeamModeSelector mode={mode} onModeChange={handleModeChange} disabled={saving} />
  )

  return (
    <>
      <Dialog open={open} onOpenChange={open => !open && onClose()}>
        <DialogContent
          className={
            useSimpleEditor
              ? 'flex h-[min(860px,calc(100vh-64px))] w-[800px] max-w-[calc(100vw-48px)] flex-col gap-0 overflow-hidden rounded-2xl p-0'
              : 'flex max-h-[90vh] max-w-4xl flex-col overflow-hidden'
          }
          closeButtonProps={useSimpleEditor ? { className: 'right-6 top-6' } : undefined}
          preventOutsideClick={editingBotDrawerVisible}
          data-testid="team-edit-dialog"
        >
          <DialogHeader
            className={
              useSimpleEditor ? 'shrink-0 border-b border-border px-8 py-5 pr-16' : undefined
            }
          >
            <DialogTitle className={useSimpleEditor ? 'text-xl leading-7' : undefined}>
              {isEditing ? t('common:teams.edit_title') : t('common:teams.create_title')}
            </DialogTitle>
            <DialogDescription>
              {useSimpleEditor
                ? t('settings:team.simple.description')
                : t('common:teams.description')}
            </DialogDescription>
          </DialogHeader>

          <div
            className={
              useSimpleEditor
                ? 'min-h-0 flex-1 space-y-8 overflow-y-auto px-8 py-6 [scrollbar-gutter:stable]'
                : 'min-h-0 flex-1 space-y-5 overflow-y-auto py-4 pr-4 [scrollbar-gutter:stable]'
            }
            data-testid="team-edit-scroll-content"
          >
            {useSimpleEditor ? (
              <>
                {isEditing && technicalNameUnlocked && (
                  <div
                    className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900"
                    data-testid="team-identity-change-warning"
                  >
                    {t('common:teams.identity_change_warning')}
                  </div>
                )}
                {leaderBotFailed && (
                  <div role="alert">
                    <p>{t('common:teams.loading')}</p>
                    <Button
                      variant="outline"
                      data-testid="team-leader-load-retry"
                      onClick={reloadLeaderBot}
                    >
                      {t('common:actions.retry')}
                    </Button>
                  </div>
                )}
                <SimpleTeamEditForm
                  collaborationModeSelector={collaborationModeSelector}
                  name={name}
                  setName={setName}
                  isEditing={isEditing}
                  nameEditable={!isEditing || technicalNameUnlocked}
                  onToggleNameEdit={isEditing ? handleTechnicalNameEditToggle : undefined}
                  displayName={displayName}
                  setDisplayName={setDisplayName}
                  description={description}
                  setDescription={setDescription}
                  quickPhrases={quickPhrases}
                  onQuickPhrasesChange={setQuickPhrases}
                  inputPlaceholder={inputPlaceholder}
                  onInputPlaceholderChange={setInputPlaceholder}
                  bindMode={bindMode}
                  effectiveBindMode={effectiveSimpleBindMode}
                  setBindMode={handleSimpleBindModeChange}
                  icon={icon}
                  setIcon={setIcon}
                  requiresWorkspace={requiresWorkspace}
                  setRequiresWorkspace={setRequiresWorkspace}
                  executorMode={simpleExecutorMode}
                  setExecutorMode={handleSimpleExecutorModeChange}
                  codingRuntime={simpleCodingRuntime}
                  setCodingRuntime={value => setSimpleField('simpleCodingRuntime', value)}
                  shells={shells}
                  customShellName={simpleCustomShellName}
                  setCustomShellName={value => setSimpleField('simpleCustomShellName', value)}
                  modelName={simpleModelName}
                  modelType={simpleModelType}
                  modelNamespace={simpleModelNamespace}
                  models={simpleModels}
                  loadingModels={simpleLoadingModels}
                  onModelChange={value => {
                    setSimpleField('simpleModelName', value.name)
                    setSimpleField('simpleModelType', value.type)
                    setSimpleField('simpleModelNamespace', value.namespace)
                    setSimpleField('simpleModelId', value.id ?? null)
                  }}
                  selectedSkills={simpleSelectedSkills}
                  selectedSkillRefs={simpleSelectedSkillRefs}
                  preloadSkills={simplePreloadSkills}
                  onPreloadSkillsChange={value => setSimpleField('simplePreloadSkills', value)}
                  supportsPreloadSkills={simpleSupportsPreloadSkills}
                  availableSkills={simpleAvailableSkills}
                  allSkills={simpleAllSkills}
                  loadingSkills={simpleLoadingSkills}
                  skillsError={simpleSkillsError}
                  onSkillsChange={(skills, refs) => {
                    setSimpleField('simpleSelectedSkills', skills)
                    setSimpleField('simpleSelectedSkillRefs', refs)
                    setSimpleField('simplePreloadSkills', prev =>
                      prev.filter(skillName => skills.includes(skillName))
                    )
                  }}
                  onReloadSkills={reloadSimpleSkills}
                  defaultKnowledgeBaseRefs={simpleDefaultKnowledgeBaseRefs}
                  knowledgeBinding={knowledgeBinding}
                  onDefaultKnowledgeBaseRefsChange={value =>
                    setSimpleField('simpleDefaultKnowledgeBaseRefs', value)
                  }
                  mcpConfig={simpleMcpConfig}
                  onMcpConfigChange={value => setSimpleField('simpleMcpConfig', value)}
                  mcpAgentType={simpleMcpAgentType}
                  prompt={simplePrompt}
                  onPromptChange={value => setSimpleField('simplePrompt', value)}
                  inheritBaseCapabilities={simpleInheritBaseCapabilities}
                  onInheritBaseCapabilitiesChange={value =>
                    setSimpleField('simpleInheritBaseCapabilities', value)
                  }
                  toast={toast}
                  scope={knowledgeScope}
                  groupName={knowledgeGroupName}
                />
              </>
            ) : (
              <>
                {/* Basic Info Section */}
                <TeamBasicInfoForm
                  name={name}
                  setName={setName}
                  nameEditable={!isEditing || technicalNameUnlocked}
                  onToggleNameEdit={isEditing ? handleTechnicalNameEditToggle : undefined}
                  displayName={displayName}
                  setDisplayName={setDisplayName}
                  description={description}
                  setDescription={setDescription}
                  quickPhrases={quickPhrases}
                  onQuickPhrasesChange={setQuickPhrases}
                  inputPlaceholder={inputPlaceholder}
                  onInputPlaceholderChange={setInputPlaceholder}
                  bindMode={bindMode}
                  setBindMode={setBindMode}
                  icon={icon}
                  setIcon={setIcon}
                  requiresWorkspace={requiresWorkspace}
                  setRequiresWorkspace={setRequiresWorkspace}
                />
                {isEditing && technicalNameUnlocked && (
                  <div
                    className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900"
                    data-testid="team-identity-change-warning"
                  >
                    {t('common:teams.identity_change_warning')}
                  </div>
                )}

                {collaborationModeSelector}

                {/* Mode-specific Editor Section */}
                <TeamModeEditor
                  mode={mode}
                  filteredBots={filteredBots}
                  shells={shells}
                  setBots={setBots}
                  selectedBotKeys={selectedBotKeys}
                  setSelectedBotKeys={setSelectedBotKeys}
                  leaderBotId={leaderBotId}
                  setLeaderBotId={setLeaderBotId}
                  editingTeam={editingTeam}
                  editingTeamId={editingTeamId}
                  toast={toast}
                  unsavedPrompts={unsavedPrompts}
                  teamPromptMap={teamPromptMap}
                  isDifyLeader={isDifyLeader}
                  leaderOptions={leaderOptions}
                  allowedAgentsForMode={effectiveAllowedAgents}
                  botEditRef={botEditRef}
                  scope={scope}
                  groupName={groupName}
                  modelCategoryType={getModelCategoryTypeForBindMode(bindMode)}
                  requireConfirmationMap={requireConfirmationMap}
                  setRequireConfirmationMap={setRequireConfirmationMap}
                  contextPassingMap={contextPassingMap}
                  setContextPassingMap={setContextPassingMap}
                  onEditBot={handleEditBot}
                  onCreateBot={handleCreateBot}
                  onCloneBot={handleCloneBot}
                  onOpenPromptDrawer={handleOpenPromptDrawer}
                  onLeaderChange={onLeaderChange}
                />
              </>
            )}

            <div data-testid="team-save-publish-section">
              {usesFixedCreateTarget ? (
                <div
                  className="rounded-lg border border-border bg-surface px-4 py-3"
                  data-testid="team-fixed-create-target"
                >
                  <div className="text-sm font-medium text-text-primary">
                    {t('common:teams.create_target')}
                  </div>
                  <div className="mt-1 text-sm text-text-secondary">{fixedCreateTargetLabel}</div>
                  <div className="mt-1 text-xs text-text-muted">
                    {t('common:teams.create_target_description')}
                  </div>
                </div>
              ) : (
                <div data-testid="team-publish-scope-section">
                  <CapabilityScopeSelector
                    value={publishTarget}
                    groups={availableWritableGroups}
                    groupName={publishGroupName}
                    groupNames={publishGroupNames}
                    onChange={handlePublishTargetChange}
                    existingResource={isEditing}
                    multipleGroups
                    sourceGroupName={!isEditing ? creationNamespace : undefined}
                    compact={useSimpleEditor}
                    groupsError={availableWritableGroupsError}
                    groupsLoading={availableWritableGroupsLoading}
                    onRetryGroups={reloadWritableGroups}
                  />
                </div>
              )}
            </div>
            {publishTarget === 'marketplace' && (
              <>
                <div className="space-y-2" data-testid="team-marketplace-tags-section">
                  <h3 className="text-sm font-medium text-text-primary">
                    {t('resource-library:marketplace_tags.field_label')}
                  </h3>
                  <MarketplaceTagSelector
                    value={marketplaceTags}
                    onChange={handleMarketplaceTagsChange}
                  />
                </div>
                <div data-testid="team-marketplace-example-conversations-section">
                  <ExampleConversationsEditor
                    value={marketplaceExampleConversations}
                    onChange={handleMarketplaceExampleConversationsChange}
                    testIdPrefix="team-marketplace-example-conversations"
                  />
                </div>
              </>
            )}
          </div>

          <DialogFooter
            className={
              useSimpleEditor ? 'shrink-0 border-t border-border bg-base px-8 py-4' : undefined
            }
          >
            {knowledgeBinding.status === 'failed' && (
              <KnowledgeBindingValidationError validation={knowledgeBinding} />
            )}
            {useSimpleEditor &&
              knowledgeBinding.status === 'ready' &&
              knowledgeBinding.blocksSave && (
                <div role="alert" className="text-sm text-error">
                  {t('knowledge:picker.invalidBinding')}
                </div>
              )}
            <Button variant="outline" onClick={onClose}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              onClick={() => void handleSave()}
              disabled={
                saving ||
                (publishTarget === 'team' && publishGroupNames.length === 0) ||
                (useSimpleEditor &&
                  (leaderBotPending ||
                    knowledgeBinding.blocksSave ||
                    loadingShells ||
                    (!!simpleModelName && simpleLoadingModels)))
              }
              variant="primary"
            >
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {saving ? t('common:actions.saving') : t('common:actions.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TeamIdentityConfirmDialog
        open={identityConfirmVisible}
        title={t('common:teams.identity_change_confirm_title')}
        description={t('common:teams.identity_change_confirm_message')}
        currentName={formTeam?.name || ''}
        confirmation={identityConfirmation}
        confirmationLabel={t('common:teams.confirm_name_label', {
          name: formTeam?.name || '',
        })}
        cancelLabel={t('common:actions.cancel')}
        confirmLabel={t('common:teams.force_identity_change')}
        busy={saving}
        destructive
        onConfirmationChange={setIdentityConfirmation}
        onOpenChange={setIdentityConfirmVisible}
        onConfirm={() => {
          setIdentityConfirmVisible(false)
          void handleSave({
            identityConfirmed: true,
            publicationReductionConfirmed: scopeReductionConfirmed,
          })
        }}
      />

      <AlertDialog
        open={scopeReductionConfirmVisible}
        onOpenChange={setScopeReductionConfirmVisible}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('common:teams.private_scope_confirm_title')}</AlertDialogTitle>
            <AlertDialogDescription className="flex items-start gap-3 rounded-lg border border-warning/30 bg-warning/10 p-3 text-left text-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="leading-relaxed">
                {t('common:teams.private_scope_confirm_message')}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="confirm-team-private-scope"
              onClick={() => {
                setScopeReductionConfirmed(true)
                void handleSave({ publicationReductionConfirmed: true })
              }}
            >
              {t('common:teams.confirm_private_scope')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bot edit drawer */}
      <TeamEditDrawer
        bots={bots}
        setBots={setBots}
        editingBotId={editingBotId}
        setEditingBotId={setEditingBotId}
        visible={editingBotDrawerVisible}
        setVisible={setEditingBotDrawerVisible}
        toast={toast}
        mode={drawerMode}
        editingTeam={editingTeam}
        onTeamUpdate={handleTeamUpdate}
        cloningBot={cloningBot}
        setCloningBot={setCloningBot}
        selectedBotKeys={selectedBotKeys}
        leaderBotId={leaderBotId}
        unsavedPrompts={unsavedPrompts}
        setUnsavedPrompts={setUnsavedPrompts}
        allowedAgents={effectiveAllowedAgents}
        scope={scope}
        groupName={groupName}
        targetGroupNames={publishTarget === 'team' ? publishGroupNames : []}
        crossNamespaceClone={
          cloningBot !== null &&
          (cloningBot.namespace || 'default') !==
            (scope === 'group' && groupName ? groupName : 'default')
        }
        targetGroupsLoading={agentBindingsLoading}
        targetGroupsError={agentBindingsError}
        onRetryTargetGroups={() => void retryAgentBindings()}
      />

      {/* Mode change confirmation dialog */}
      <TeamModeChangeDialog
        open={modeChangeDialogVisible}
        onOpenChange={setModeChangeDialogVisible}
        onConfirm={handleConfirmModeChange}
        onCancel={handleCancelModeChange}
      />
    </>
  )
}

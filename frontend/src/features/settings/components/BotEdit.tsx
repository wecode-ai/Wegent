// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import React, {
  useCallback,
  useState,
  useEffect,
  useMemo,
  useRef,
  useImperativeHandle,
  forwardRef,
} from 'react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Loader2, XIcon, SettingsIcon, Edit, Wand2 } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  GroupedModelSelect,
  type ModelCascadeLabels,
  type SpecialModelOption,
} from '@/components/model-select/ModelCascadeSelect'
import McpConfigSection from './McpConfigSection'
import SkillManagementModal from './skills/SkillManagementModal'
import { RichSkillSelector } from './skills/RichSkillSelector'
import DifyBotConfig from './DifyBotConfig'
import PromptFineTuneDialog from '@/features/prompt-tune/components/PromptFineTuneDialog'
import { KnowledgeBaseMultiSelector } from './knowledge/KnowledgeBaseMultiSelector'

import { Bot } from '@/types/api'
import { useBotRoutingEdit } from './team-edit/useBotRoutingEdit'
import { botApis, CreateBotRequest, KnowledgeBaseDefaultRef, SkillRefMeta } from '@/apis/bots'
import {
  isPredefinedModel,
  getModelFromConfig,
  getModelTypeFromConfig,
  getModelNamespaceFromConfig,
  createPredefinedModelConfig,
  getAllowedModelsFromConfig,
  AllowedModelRef,
} from '@/features/settings/services/bots'
import { modelApis, UnifiedModel, ModelTypeEnum, type ModelCategoryType } from '@/apis/models'
import { filterSelectableShells, shellApis, UnifiedShell } from '@/apis/shells'
import type { UnifiedSkill } from '@/apis/skills'
import { publicResourceApis, PublicBotFormData } from '@/apis/publicResources'
import { useTranslation } from '@/hooks/useTranslation'
import { useBotSkillOptions } from '@/hooks/useBotSkillOptions'
import {
  adaptMcpConfigForShell,
  isMcpCapableShellType,
  isValidAgentType,
} from '../utils/mcpTypeAdapter'
import { buildSkillRefsFromSelection } from '../utils/skillRefResolver'
import { filterVisibleSkills } from '@/utils/skillVisibility'
import { shellSupportsPreloadSkills } from './team-edit/simple-team-edit-utils'
import { resolveSelectedModel } from './team-edit/model-select-utils'

/** Agent types supported by the system */
export type AgentType = 'Codex' | 'ClaudeCode' | 'Agno' | 'Dify'

/** Interface for bot data returned by getBotData */
export interface BotFormData {
  name: string
  shell_name: string
  agent_config: Record<string, unknown>
  model_category_type?: ModelCategoryType
  model_id: number | null
  secondary_model_name: string | null
  secondary_model_namespace: string
  secondary_model_id: number | null
  system_prompt: string
  mcp_servers: Record<string, unknown>
  default_knowledge_base_refs: KnowledgeBaseDefaultRef[]
  skills: string[]
  skill_refs: Record<string, SkillRefMeta>
  preload_skills: string[]
  preload_skill_refs: Record<string, SkillRefMeta>
}

/** Interface for validation result */
export interface BotValidationResult {
  isValid: boolean
  error?: string
}

/** Ref interface exposed by BotEdit */
export interface BotEditRef {
  /** Get current bot form data */
  getBotData: () => BotFormData | null
  /** Validate bot form data */
  validateBot: () => BotValidationResult
  /** Save bot (create or update) and return the bot id */
  saveBot: () => Promise<number | null>
}

interface BotEditProps {
  bots: Bot[]
  setBots: React.Dispatch<React.SetStateAction<Bot[]>>
  editingBotId: number
  cloningBot: Bot | null
  onClose: () => void
  toast: ReturnType<typeof import('@/hooks/use-toast').useToast>['toast']
  /** Whether the component is embedded in another component (hides back button) */
  embedded?: boolean
  /** Whether the component is in read-only mode */
  readOnly?: boolean
  /** Callback when user clicks edit button in read-only mode */
  onEditClick?: () => void
  /** Callback when user clicks cancel button in edit mode (only for embedded mode) */
  onCancelEdit?: () => void
  /** List of allowed agent types for filtering. If not provided, all agents are shown */
  allowedAgents?: AgentType[]
  /** Whether to hide action buttons (save/edit/cancel) - useful when parent handles saving */
  hideActions?: boolean
  /** Scope for filtering shells */
  scope?: 'personal' | 'group' | 'all' | 'public'
  /** Group name when scope is 'group' */
  groupName?: string
  /** Existing Agent context; never applied when creating or cloning a Bot */
  teamId?: number
  /** Team groups that authorize shared Skills when saving a member Bot */
  targetGroupNames?: string[]
  /** Whether a cloned Bot is saved into a different namespace from its source Team */
  crossNamespaceClone?: boolean
  /** Whether the owning Team's target groups are still being resolved */
  targetGroupsLoading?: boolean
  /** Whether the owning Team's target groups failed to load */
  targetGroupsError?: boolean
  /** Retry loading the owning Team's target groups */
  onRetryTargetGroups?: () => void
  /** Model category allowed by the owning team's bind mode */
  modelCategoryType?: ModelCategoryType
  /** Allow a Chat Bot to bind a generation model as its primary model */
  allowGenerationPrimaryModel?: boolean
}

const EMPTY_TARGET_GROUP_NAMES: string[] = []

const BotEditInner: React.ForwardRefRenderFunction<BotEditRef, BotEditProps> = (
  {
    bots,
    setBots,
    editingBotId,
    cloningBot,
    onClose,
    toast,
    embedded = false,
    readOnly = false,
    onEditClick,
    onCancelEdit,
    allowedAgents,
    hideActions = false,
    scope,
    groupName,
    teamId,
    targetGroupNames = EMPTY_TARGET_GROUP_NAMES,
    crossNamespaceClone = false,
    targetGroupsLoading = false,
    targetGroupsError = false,
    onRetryTargetGroups,
    modelCategoryType = 'llm',
    allowGenerationPrimaryModel = false,
  },
  ref
) => {
  const { t, i18n } = useTranslation()

  const [botSaving, setBotSaving] = useState(false)
  const [shells, setShells] = useState<UnifiedShell[]>([])
  const [loadingShells, setLoadingShells] = useState(false)
  const [models, setModels] = useState<UnifiedModel[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const [isCustomModel, setIsCustomModel] = useState(false)
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedModelType, setSelectedModelType] = useState<ModelTypeEnum | undefined>(undefined)
  const [selectedModelNamespace, setSelectedModelNamespace] = useState<string | undefined>(
    undefined
  )
  const [selectedModelId, setSelectedModelId] = useState<number | null>(null)
  const [selectedSecondaryModel, setSelectedSecondaryModel] = useState('')
  const [selectedSecondaryModelType, setSelectedSecondaryModelType] = useState<
    ModelTypeEnum | undefined
  >(undefined)
  const [selectedSecondaryModelNamespace, setSelectedSecondaryModelNamespace] = useState<
    string | undefined
  >(undefined)
  const [selectedSecondaryModelId, setSelectedSecondaryModelId] = useState<number | null>(null)
  const modelSelectionChanged = useRef({ primary: false, secondary: false })
  const [selectedProtocol, setSelectedProtocol] = useState('')
  // Whether to restrict available models (allowed_models whitelist)
  const [restrictModels, setRestrictModels] = useState(false)
  const [allowedModels, setAllowedModels] = useState<AllowedModelRef[]>([])

  // Current editing object
  const editingBot = editingBotId > 0 ? bots.find(b => b.id === editingBotId) || null : null

  const baseBot = useMemo(() => {
    if (editingBot) {
      return editingBot
    }
    if (editingBotId === 0 && cloningBot) {
      return cloningBot
    }
    return null
  }, [editingBot, editingBotId, cloningBot])

  const [botName, setBotName] = useState(baseBot?.name || '')
  // Use shell_name for the selected shell, fallback to shell_type for backward compatibility
  const [agentName, setAgentName] = useState(baseBot?.shell_name || baseBot?.shell_type || '')
  // Helper function to remove protocol from agent_config for display
  const getAgentConfigWithoutProtocol = (config: Record<string, unknown> | undefined): string => {
    if (!config) return ''

    const { protocol: _, ...rest } = config
    return Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : ''
  }
  const [agentConfig, setAgentConfig] = useState(
    baseBot?.agent_config ? getAgentConfigWithoutProtocol(baseBot.agent_config) : ''
  )

  const [prompt, setPrompt] = useState(baseBot?.system_prompt || '')
  const [mcpConfig, setMcpConfig] = useState(
    baseBot?.mcp_servers ? JSON.stringify(baseBot.mcp_servers, null, 2) : ''
  )
  const [defaultKnowledgeBaseRefs, setDefaultKnowledgeBaseRefs] = useState<
    KnowledgeBaseDefaultRef[]
  >(baseBot?.default_knowledge_base_refs || [])
  const [selectedSkills, setSelectedSkills] = useState<string[]>(baseBot?.skills || [])
  const [preloadSkills, setPreloadSkills] = useState<string[]>(baseBot?.preload_skills || [])
  const [selectedSkillRefs, setSelectedSkillRefs] = useState<Record<string, SkillRefMeta>>(
    baseBot?.skill_refs || {}
  )
  const [_agentConfigError, setAgentConfigError] = useState(false)

  const resetAgentDependentConfig = useCallback(() => {
    setIsCustomModel(false)
    setSelectedModel('')
    setSelectedModelType(undefined)
    setSelectedModelNamespace(undefined)
    setSelectedSecondaryModel('')
    setSelectedSecondaryModelType(undefined)
    setSelectedSecondaryModelNamespace(undefined)
    setAgentConfig('')
    setAgentConfigError(false)
    setModels([])
    setSelectedProtocol('')
  }, [])

  const [skillManagementModalOpen, setSkillManagementModalOpen] = useState(false)
  const [promptFineTuneOpen, setPromptFineTuneOpen] = useState(false)

  // Check if current agent is Dify
  const isDifyAgent = useMemo(() => agentName === 'Dify', [agentName])
  const mcpAgentType = useMemo(
    () => (isValidAgentType(agentName) ? agentName : undefined),
    [agentName]
  )
  const primaryModels = useMemo(() => {
    if (allowGenerationPrimaryModel) {
      return models.filter(
        model => model.modelCategoryType === 'llm' || model.modelCategoryType === 'video'
      )
    }
    return models.filter(model => model.modelCategoryType === modelCategoryType)
  }, [allowGenerationPrimaryModel, modelCategoryType, models])
  const selectedModelObject = useMemo(
    () =>
      resolveSelectedModel(
        primaryModels,
        selectedModel,
        selectedModelType,
        selectedModelNamespace,
        modelCategoryType
      ),
    [modelCategoryType, primaryModels, selectedModel, selectedModelNamespace, selectedModelType]
  )
  const secondaryModels = useMemo(
    () => models.filter(model => model.modelCategoryType === 'llm'),
    [models]
  )
  const selectedSecondaryModelObject = useMemo(
    () =>
      resolveSelectedModel(
        secondaryModels,
        selectedSecondaryModel,
        selectedSecondaryModelType,
        selectedSecondaryModelNamespace,
        'llm'
      ),
    [
      secondaryModels,
      selectedSecondaryModel,
      selectedSecondaryModelNamespace,
      selectedSecondaryModelType,
    ]
  )
  const primaryModelIsVideo = selectedModelObject?.modelCategoryType === 'video'
  const videoPrimaryRequired = modelCategoryType === 'video'
  const showVideoPrimaryControls = videoPrimaryRequired || primaryModelIsVideo
  const selectedShellType = useMemo(() => {
    const selectedShell = shells.find(shell => shell.name === agentName)
    return selectedShell?.shellType || agentName
  }, [agentName, shells])
  const {
    active: routed,
    fields: routingFields,
    buildUpdate,
  } = useBotRoutingEdit(
    scope === 'public' ? null : editingBot,
    selectedShellType,
    'bot-default-model-select',
    readOnly
  )
  const selectableAllowedModels = useMemo(
    () =>
      primaryModels.filter(model => !allowedModels.some(allowed => allowed.name === model.name)),
    [allowedModels, primaryModels]
  )
  const modelCascadeLabels: ModelCascadeLabels = useMemo(
    () => ({
      ungrouped: t('common:models.ungrouped', 'Ungrouped'),
      uncategorized: t('common:models.uncategorized', 'Uncategorized'),
      searchPlaceholder: t('common:models.search_models', 'Search models or groups...'),
      searchResults: t('common:models.search_results', 'Search results'),
      noModels: t('common:bot.no_available_models'),
      noMatch: t('common:models.no_match', 'No matching models'),
      primaryGroups: t('common:models.primary_groups', 'Primary groups'),
      secondaryGroups: t('common:models.secondary_groups', 'Secondary groups'),
    }),
    [t]
  )
  const noModelOption: SpecialModelOption[] = useMemo(
    () => [
      {
        key: '__none__',
        label: t('common:bot.no_model_binding'),
      },
    ],
    [t]
  )

  const updateAgentName = useCallback(
    (value: string) => {
      if (value !== agentName) {
        modelSelectionChanged.current = { primary: true, secondary: true }
        setSelectedModelId(null)
        setSelectedSecondaryModelId(null)
        resetAgentDependentConfig()

        // Adapt MCP config when switching agent type.
        if (mcpConfig.trim()) {
          try {
            const currentMcpConfig = JSON.parse(mcpConfig)
            if (isMcpCapableShellType(value)) {
              const adaptedConfig = adaptMcpConfigForShell(currentMcpConfig, value)
              setMcpConfig(JSON.stringify(adaptedConfig, null, 2))
            } else {
              console.warn(`Unknown agent type "${value}", skipping MCP config adaptation`)
            }
          } catch (error) {
            console.warn('Failed to adapt MCP config on agent change:', error)
          }
        }
      }
      setAgentName(value)
    },
    [agentName, mcpConfig, resetAgentDependentConfig]
  )

  // Documentation handlers
  const handleOpenModelDocs = useCallback(() => {
    const lang = i18n.language === 'zh-CN' ? 'zh' : 'en'
    const docsUrl = `https://github.com/wecode-ai/wegent/blob/main/docs/${lang}/user-guide/configuring-models.md`
    window.open(docsUrl, '_blank')
  }, [i18n.language])

  const handleOpenShellDocs = useCallback(() => {
    const lang = i18n.language === 'zh-CN' ? 'zh' : 'en'
    const docsUrl = `https://github.com/wecode-ai/wegent/blob/main/docs/${lang}/user-guide/configuring-shells.md`
    window.open(docsUrl, '_blank')
  }, [i18n.language])

  // Get shells list (including both public and user-defined shells)
  useEffect(() => {
    // Wait for scope to be defined before fetching
    if (scope === undefined) {
      return
    }

    const fetchShells = async () => {
      setLoadingShells(true)
      try {
        let shellData: UnifiedShell[] = []

        if (scope === 'public') {
          // For public scope, use public resource API
          shellData = await publicResourceApis.getPublicShells()
        } else {
          // For other scopes, use regular shell API
          const response = await shellApis.getUnifiedShells(scope, groupName)
          shellData = response.data || []
        }

        // Filter shells based on allowedAgents prop (using shellType as agent type)
        let filteredShells = filterSelectableShells(shellData)
        if (allowedAgents && allowedAgents.length > 0) {
          filteredShells = filteredShells.filter(shell =>
            allowedAgents.includes(shell.shellType as AgentType)
          )
        }
        setShells(filteredShells)
      } catch (error) {
        console.error('Failed to fetch shells:', error)
        toast({
          variant: 'destructive',
          title: t('common:bot.errors.fetch_agents_failed'),
        })
      } finally {
        setLoadingShells(false)
      }
    }

    fetchShells()
  }, [toast, t, allowedAgents, scope, groupName])

  useEffect(() => {
    if (!allowedAgents || allowedAgents.length === 0 || shells.length === 0) return

    const selectedShell = shells.find(shell => shell.name === agentName)
    if (selectedShell) return

    updateAgentName(shells[0].name)
  }, [allowedAgents, agentName, shells, updateAgentName])

  // Check if current agent supports skills.
  const supportsSkills = useMemo(() => {
    return (
      selectedShellType === 'Codex' ||
      selectedShellType === 'ClaudeCode' ||
      selectedShellType === 'Chat'
    )
  }, [selectedShellType])

  // Check if current agent supports preload skills
  const supportsPreloadSkills = useMemo(() => {
    const selectedShell = shells.find(s => s.name === agentName)
    return shellSupportsPreloadSkills(selectedShell || { name: agentName })
  }, [agentName, shells])

  // Filter skills based on current shell type
  // Note: bindShells filtering is deprecated, skills can be used in any context
  const filterSkillsByShellType = useCallback((skills: UnifiedSkill[]): UnifiedSkill[] => {
    return skills
  }, [])

  const filterSelectableSkills = useCallback(
    (skills: UnifiedSkill[]): UnifiedSkill[] => {
      return scope === 'public' ? skills : filterVisibleSkills(skills)
    },
    [scope]
  )

  const {
    skills: allSkills,
    loading: loadingSkills,
    error: skillsError,
    reload: reloadSkills,
  } = useBotSkillOptions(
    {
      botId: editingBotId > 0 ? editingBotId : undefined,
      namespace: editingBot?.namespace || (scope === 'group' ? groupName : undefined) || 'default',
      targetGroupNames:
        targetGroupNames.length > 0 && !crossNamespaceClone ? targetGroupNames : undefined,
    },
    supportsSkills,
    scope === 'public'
  )
  const availableSkills = useMemo(
    () => filterSkillsByShellType(filterSelectableSkills(allSkills)),
    [allSkills, filterSkillsByShellType, filterSelectableSkills]
  )

  // Fetch corresponding model list when agentName changes
  useEffect(() => {
    if (!agentName || routed) {
      setLoadingModels(false)
      setModels([])
      return
    }

    const fetchModels = async () => {
      setLoadingModels(true)
      try {
        // Find the selected shell to get its shellType for model filtering
        const selectedShell = shells.find(s => s.name === agentName)
        // Use shell's shellType for model filtering, fallback to agentName for public shells
        const shellType = selectedShell?.shellType || agentName

        let modelData: UnifiedModel[] = []

        if (scope === 'public') {
          // For public scope, use public resource API
          modelData = await publicResourceApis.getPublicModels(
            shellType,
            allowGenerationPrimaryModel || modelCategoryType === 'video'
              ? undefined
              : modelCategoryType
          )
        } else {
          // Use the new unified models API which includes type information
          // Pass scope and groupName to filter models based on current context
          const response = await modelApis.getUnifiedModels(
            shellType,
            false,
            scope,
            groupName,
            allowGenerationPrimaryModel || modelCategoryType === 'video'
              ? undefined
              : modelCategoryType
          )
          modelData = response.data
        }

        const primaryModelData = allowGenerationPrimaryModel
          ? modelData.filter(
              model => model.modelCategoryType === 'llm' || model.modelCategoryType === 'video'
            )
          : modelData.filter(model => model.modelCategoryType === modelCategoryType)

        setModels(modelData)

        // After loading models, check if we should restore the bot's saved model
        // This handles the case when editing an existing bot with a predefined model
        // Only restore if the current agentName matches the baseBot's shell_name
        // (i.e., user hasn't switched to a different agent)
        const hasConfig = baseBot?.agent_config && Object.keys(baseBot.agent_config).length > 0
        // Use shell_name for comparison, fallback to shell_type for backward compatibility
        const baseBotShellName = baseBot?.shell_name || baseBot?.shell_type
        const agentMatches = baseBotShellName === agentName
        const isPredefined = hasConfig && isPredefinedModel(baseBot.agent_config)

        if (hasConfig && agentMatches && isPredefined && !modelSelectionChanged.current.primary) {
          const savedModelName = getModelFromConfig(baseBot.agent_config)
          const savedModelType = getModelTypeFromConfig(baseBot.agent_config)
          const savedModelNamespace = getModelNamespaceFromConfig(baseBot.agent_config)
          const foundModel = primaryModelData.find((m: UnifiedModel) => {
            const typeMatches = !savedModelType || m.type === savedModelType
            const namespaceMatches =
              (m.namespace || 'default') === (savedModelNamespace || 'default')
            return m.name === savedModelName && typeMatches && namespaceMatches
          })
          if (savedModelName) {
            setSelectedModel(savedModelName)
            setSelectedModelType(foundModel?.type ?? savedModelType)
            setSelectedModelNamespace(foundModel?.namespace || savedModelNamespace || 'default')
            // Restoring a saved reference is not an explicit catalog selection.
            setSelectedModelId(null)
          } else {
            setSelectedModel('')
            setSelectedModelType(undefined)
            setSelectedModelNamespace(undefined)
            setSelectedModelId(null)
          }
        }

        const secondaryModel = modelData.find(
          model =>
            model.modelCategoryType === 'llm' &&
            model.name === baseBot?.secondary_model_name &&
            (model.namespace || 'default') === (baseBot?.secondary_model_namespace || 'default')
        )
        if (baseBot?.secondary_model_name && !modelSelectionChanged.current.secondary) {
          setSelectedSecondaryModel(baseBot.secondary_model_name)
          setSelectedSecondaryModelType(secondaryModel?.type)
          setSelectedSecondaryModelNamespace(baseBot.secondary_model_namespace || 'default')
          // Catalog metadata is for display; it cannot identify the owner's saved binding.
          setSelectedSecondaryModelId(null)
        }
        // Note: Don't clear selectedModel here if agent changed,
        // as it's already cleared in the agent select onChange handler
      } catch (error) {
        console.error('Failed to fetch models:', error)
        toast({
          variant: 'destructive',
          title: t('common:bot.errors.fetch_models_failed'),
        })
        setModels([])
        setSelectedModel('')
        setSelectedModelType(undefined)
        setSelectedModelNamespace(undefined)
        setSelectedModelId(null)
        setSelectedSecondaryModel('')
        setSelectedSecondaryModelType(undefined)
        setSelectedSecondaryModelNamespace(undefined)
        setSelectedSecondaryModelId(null)
      } finally {
        setLoadingModels(false)
      }
    }

    fetchModels()
  }, [
    routed,
    agentName,
    shells,
    toast,
    t,
    baseBot,
    scope,
    groupName,
    modelCategoryType,
    allowGenerationPrimaryModel,
  ])

  // Key of the bot/shell combination whose MCP config was last normalized. Used
  // to skip re-normalization on shell refreshes while still re-processing when
  // the edited bot (or clone source) changes.
  const normalizedMcpKeyRef = useRef('')

  // Reset base form when switching editing object
  useEffect(() => {
    modelSelectionChanged.current = { primary: false, secondary: false }
    setSelectedModelId(null)
    setBotName(baseBot?.name || '')
    // Use shell_name for the selected shell, fallback to shell_type for backward compatibility
    setAgentName(baseBot?.shell_name || baseBot?.shell_type || '')
    setPrompt(baseBot?.system_prompt || '')
    normalizedMcpKeyRef.current = ''

    if (baseBot?.mcp_servers) {
      setMcpConfig(JSON.stringify(baseBot.mcp_servers, null, 2))
    } else {
      setMcpConfig('')
    }

    setSelectedSkills(baseBot?.skills || [])
    setDefaultKnowledgeBaseRefs(baseBot?.default_knowledge_base_refs || [])
    setPreloadSkills(baseBot?.preload_skills || [])
    setSelectedSkillRefs(baseBot?.skill_refs || {})
    setSelectedSecondaryModel(baseBot?.secondary_model_name || '')
    setSelectedSecondaryModelType(undefined)
    setSelectedSecondaryModelNamespace(baseBot?.secondary_model_namespace || undefined)
    setSelectedSecondaryModelId(null)
    setAgentConfigError(false)

    if (baseBot?.agent_config) {
      // Remove protocol from display - it's managed separately via dropdown
      setAgentConfig(getAgentConfigWithoutProtocol(baseBot.agent_config))
    } else {
      setAgentConfig('')
    }
  }, [editingBotId, baseBot])

  // Normalize the MCP config once the bot's shell type is known. Deliberately
  // skips later shell refreshes (e.g. publish-scope switches) so they do not
  // discard a create draft or unsaved edits of an existing bot.
  useEffect(() => {
    if (!baseBot?.mcp_servers) return

    const shellName = baseBot.shell_name || baseBot.shell_type || ''
    const shell = shells.find(s => s.name === shellName)
    const agentType = shell?.shellType
    if (!agentType || !isMcpCapableShellType(agentType)) return

    const key = `${editingBotId}:${shellName}:${agentType}`
    if (normalizedMcpKeyRef.current === key) return

    normalizedMcpKeyRef.current = key
    setMcpConfig(JSON.stringify(adaptMcpConfigForShell(baseBot.mcp_servers, agentType), null, 2))
  }, [baseBot, editingBotId, shells])

  // Initialize model-related data after agents and models are loaded
  useEffect(() => {
    // Check if agent_config is empty or doesn't exist
    const hasValidConfig = baseBot?.agent_config && Object.keys(baseBot.agent_config).length > 0

    if (routed || !hasValidConfig) {
      // Default to dropdown (predefined model) mode when no config exists
      setIsCustomModel(false)
      setSelectedModel('')
      setSelectedModelNamespace(undefined)
      setSelectedProtocol('')
      setRestrictModels(false)
      setAllowedModels([])
      return
    }

    const isPredefined = isPredefinedModel(baseBot.agent_config)
    setIsCustomModel(!isPredefined)

    if (isPredefined) {
      const modelName = getModelFromConfig(baseBot.agent_config)
      const modelNamespace = getModelNamespaceFromConfig(baseBot.agent_config)
      setSelectedModel(modelName)
      setSelectedModelNamespace(modelNamespace)
      setSelectedProtocol('')
      // Restore allowed_models whitelist
      const savedAllowedModels = getAllowedModelsFromConfig(
        baseBot.agent_config as Record<string, unknown>
      )
      setAllowedModels(savedAllowedModels)
      setRestrictModels(savedAllowedModels.length > 0)
    } else {
      setSelectedModel('')
      setSelectedModelNamespace(undefined)
      // Extract protocol from agent_config for custom configs
      const protocol = ((baseBot.agent_config as Record<string, unknown>).protocol as string) || ''
      setSelectedProtocol(protocol)
      setRestrictModels(false)
      setAllowedModels([])
    }
  }, [baseBot, routed])

  const handleBack = useCallback(() => {
    onClose()
  }, [onClose])

  useEffect(() => {
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return

      handleBack()
    }

    window.addEventListener('keydown', handleEsc)
    return () => window.removeEventListener('keydown', handleEsc)
  }, [handleBack])

  // Validate bot form data
  const validateBot = useCallback((): BotValidationResult => {
    if (!botName.trim() || !agentName.trim()) {
      return { isValid: false, error: t('common:bot.errors.required') }
    }

    if (allowedAgents && allowedAgents.length > 0) {
      const selectedShell = shells.find(shell => shell.name === agentName)
      const shellType = selectedShell?.shellType || agentName
      if (!allowedAgents.includes(shellType as AgentType)) {
        return { isValid: false, error: t('common:bot.errors.required') }
      }
    }

    // For Dify agent, validate config
    if (isDifyAgent) {
      const trimmedConfig = agentConfig.trim()
      if (!trimmedConfig) {
        return { isValid: false, error: t('common:bot.errors.agent_config_json') }
      }
      try {
        const parsed = JSON.parse(trimmedConfig)
        const env = (parsed as Record<string, unknown>)?.env as Record<string, unknown> | undefined
        if (!env?.DIFY_API_KEY || !env?.DIFY_BASE_URL) {
          return { isValid: false, error: t('common:bot.errors.dify_required_fields') }
        }
      } catch {
        return { isValid: false, error: t('common:bot.errors.agent_config_json') }
      }
    } else if (isCustomModel) {
      if (!selectedProtocol) {
        return { isValid: false, error: t('common:bot.errors.protocol_required') }
      }
      const trimmedConfig = agentConfig.trim()
      if (!trimmedConfig) {
        return { isValid: false, error: t('common:bot.errors.agent_config_json') }
      }
      try {
        JSON.parse(trimmedConfig)
      } catch {
        return { isValid: false, error: t('common:bot.errors.agent_config_json') }
      }
    }

    // Validate MCP config if present (not for Dify)
    if (!isDifyAgent && mcpConfig.trim()) {
      try {
        JSON.parse(mcpConfig)
      } catch {
        return { isValid: false, error: t('common:bot.errors.mcp_config_json') }
      }
    }

    // Rule C: If restrictModels is on with a non-empty whitelist, selectedModel must be set and in the list
    if (!isDifyAgent && !isCustomModel && restrictModels && allowedModels.length > 0) {
      if (!selectedModel) {
        return {
          isValid: false,
          error: t('settings:bot.errors.default_model_required_when_restrict'),
        }
      }
      const isInAllowed = allowedModels.some(m => m.name === selectedModel)
      if (!isInAllowed) {
        return {
          isValid: false,
          error: t('settings:bot.errors.default_model_must_be_in_allowed'),
        }
      }
    }

    if (videoPrimaryRequired && !primaryModelIsVideo) {
      return {
        isValid: false,
        error: t('settings:bot.errors.video_model_required'),
      }
    }

    if (primaryModelIsVideo && !selectedSecondaryModel) {
      return {
        isValid: false,
        error: t('settings:bot.errors.secondary_llm_model_required'),
      }
    }

    return { isValid: true }
  }, [
    botName,
    agentName,
    isDifyAgent,
    agentConfig,
    isCustomModel,
    selectedProtocol,
    mcpConfig,
    t,
    restrictModels,
    allowedModels,
    selectedModel,
    allowedAgents,
    shells,
    videoPrimaryRequired,
    primaryModelIsVideo,
    selectedSecondaryModel,
  ])

  // Get bot form data for external use
  const getBotData = useCallback((): BotFormData | null => {
    const validation = validateBot()
    if (!validation.isValid) {
      return null
    }

    let parsedAgentConfig: Record<string, unknown> = {}

    if (isDifyAgent) {
      parsedAgentConfig = JSON.parse(agentConfig.trim())
    } else if (isCustomModel) {
      const configObj = JSON.parse(agentConfig.trim())
      parsedAgentConfig = { ...configObj, protocol: selectedProtocol }
    } else {
      // createPredefinedModelConfig returns null if selectedModel is empty
      const modelConfig = createPredefinedModelConfig(
        selectedModel,
        selectedModelType,
        selectedModelNamespace,
        restrictModels ? allowedModels : undefined
      )
      parsedAgentConfig = modelConfig ?? {}
    }

    let parsedMcpConfig: Record<string, unknown> = {}
    if (!isDifyAgent && mcpConfig.trim()) {
      parsedMcpConfig = JSON.parse(mcpConfig)
      if (parsedMcpConfig && agentName && isMcpCapableShellType(agentName)) {
        parsedMcpConfig = adaptMcpConfigForShell(parsedMcpConfig, agentName)
      }
    }

    return {
      name: botName.trim(),
      shell_name: agentName.trim(),
      agent_config: parsedAgentConfig,
      model_category_type: selectedModelObject?.modelCategoryType,
      model_id: isCustomModel || isDifyAgent ? null : selectedModelId,
      secondary_model_name: primaryModelIsVideo ? selectedSecondaryModel || null : null,
      secondary_model_namespace: selectedSecondaryModelNamespace || 'default',
      secondary_model_id: primaryModelIsVideo ? selectedSecondaryModelId : null,
      system_prompt: isDifyAgent ? '' : prompt.trim() || '',
      mcp_servers: parsedMcpConfig,
      default_knowledge_base_refs: defaultKnowledgeBaseRefs,
      skills: selectedSkills.length > 0 ? selectedSkills : [],
      skill_refs: buildSkillRefsFromSelection(
        selectedSkills,
        selectedSkillRefs,
        allSkills,
        scope,
        groupName
      ),
      preload_skills: preloadSkills.length > 0 ? preloadSkills : [],
      preload_skill_refs: buildSkillRefsFromSelection(
        preloadSkills,
        selectedSkillRefs,
        allSkills,
        scope,
        groupName
      ),
    }
  }, [
    validateBot,
    isDifyAgent,
    agentConfig,
    isCustomModel,
    selectedProtocol,
    selectedModel,
    selectedModelType,
    mcpConfig,
    agentName,
    botName,
    defaultKnowledgeBaseRefs,
    prompt,
    selectedSkills,
    selectedSkillRefs,
    preloadSkills,
    allSkills,
    scope,
    groupName,
    selectedModelNamespace,
    restrictModels,
    allowedModels,
    primaryModelIsVideo,
    selectedSecondaryModel,
    selectedSecondaryModelNamespace,
    selectedModelObject?.modelCategoryType,
    selectedModelId,
    selectedSecondaryModelId,
  ])

  // Save bot and return the bot id
  const saveBot = useCallback(async (): Promise<number | null> => {
    const validation = validateBot()
    if (!validation.isValid) {
      toast({
        variant: 'destructive',
        title: validation.error,
      })
      return null
    }

    const botData = getBotData()
    if (!botData) {
      return null
    }

    setBotSaving(true)
    try {
      if (scope === 'public') {
        // For public scope, use public resource API
        const publicBotData: PublicBotFormData = {
          name: botData.name,
          shell_name: botData.shell_name,
          agent_config: botData.agent_config,
          secondary_model_name: botData.secondary_model_name,
          secondary_model_namespace: botData.secondary_model_namespace,
          system_prompt: botData.system_prompt,
          mcp_servers: botData.mcp_servers,
          skills: botData.skills,
          skill_refs: botData.skill_refs,
          preload_skills: botData.preload_skills,
          preload_skill_refs: botData.preload_skill_refs,
          namespace: 'default',
          default_knowledge_base_refs: botData.default_knowledge_base_refs,
        }

        if (editingBotId && editingBotId > 0) {
          const updated = await publicResourceApis.updatePublicBot(editingBotId, publicBotData)
          setBots(prev => prev.map(b => (b.id === editingBotId ? updated : b)))
          return updated.id
        } else {
          const created = await publicResourceApis.createPublicBot(publicBotData)
          setBots(prev => [created, ...prev])
          return created.id
        }
      } else {
        // For other scopes, use regular bot API
        const botReq: CreateBotRequest = {
          name: botData.name,
          shell_name: botData.shell_name,
          agent_config: botData.agent_config,
          model_id: botData.model_id,
          secondary_model_name: botData.secondary_model_name,
          secondary_model_namespace: botData.secondary_model_namespace,
          secondary_model_id: botData.secondary_model_id,
          system_prompt: botData.system_prompt,
          mcp_servers: botData.mcp_servers,
          default_knowledge_base_refs: botData.default_knowledge_base_refs,
          skills: botData.skills,
          skill_refs: botData.skill_refs,
          preload_skills: botData.preload_skills,
          preload_skill_refs: botData.preload_skill_refs,
          namespace: scope === 'group' && groupName ? groupName : undefined,
          target_group_names: crossNamespaceClone ? [] : targetGroupNames,
        }

        if (editingBotId && editingBotId > 0) {
          const updated = await botApis.updateBot(
            editingBotId,
            buildUpdate({
              ...botReq,
              team_id: teamId,
              target_group_names: crossNamespaceClone ? [] : targetGroupNames,
            })
          )
          setBots(prev => prev.map(b => (b.id === editingBotId ? updated : b)))
          return updated.id
        } else {
          const created = await botApis.createBot(botReq)
          setBots(prev => [created, ...prev])
          return created.id
        }
      }
    } catch (error) {
      toast({
        variant: 'destructive',
        title: (error as Error)?.message || t('common:bot.errors.save_failed'),
      })
      return null
    } finally {
      setBotSaving(false)
    }
  }, [
    validateBot,
    buildUpdate,
    getBotData,
    editingBotId,
    setBots,
    toast,
    t,
    scope,
    groupName,
    teamId,
    targetGroupNames,
    crossNamespaceClone,
  ])

  // Expose methods via ref
  // Use a stable object reference to avoid infinite loops with React 19 and Radix UI
  const refMethods = useMemo(
    () => ({
      getBotData,
      validateBot,
      saveBot,
    }),
    [getBotData, validateBot, saveBot]
  )

  useImperativeHandle(ref, () => refMethods, [refMethods])

  // Save logic
  const handleSave = async () => {
    // Use validateBot() as single source of truth for all validation rules
    const validation = validateBot()
    if (!validation.isValid) {
      toast({
        variant: 'destructive',
        title: validation.error,
      })
      return
    }

    let parsedAgentConfig: unknown = undefined

    // For Dify agent, always use custom model configuration
    if (isDifyAgent) {
      const trimmedConfig = agentConfig.trim()
      try {
        parsedAgentConfig = JSON.parse(trimmedConfig)
        setAgentConfigError(false)
      } catch {
        setAgentConfigError(true)
        toast({
          variant: 'destructive',
          title: t('common:bot.errors.agent_config_json'),
        })
        return
      }
    } else if (isCustomModel) {
      // Non-Dify custom model configuration
      const trimmedConfig = agentConfig.trim()
      try {
        const configObj = JSON.parse(trimmedConfig)
        // Add protocol to the config
        parsedAgentConfig = { ...configObj, protocol: selectedProtocol }
        setAgentConfigError(false)
      } catch {
        setAgentConfigError(true)
        toast({
          variant: 'destructive',
          title: t('common:bot.errors.agent_config_json'),
        })
        return
      }
    } else {
      // Use createPredefinedModelConfig to include bind_model_type and namespace
      // Returns null if selectedModel is empty, meaning no model binding
      const modelConfig = createPredefinedModelConfig(
        selectedModel,
        selectedModelType,
        selectedModelNamespace,
        restrictModels ? allowedModels : undefined
      )
      parsedAgentConfig = modelConfig ?? {}
    }

    let parsedMcpConfig: Record<string, unknown> | null = null

    // Skip MCP config for Dify agent
    if (!isDifyAgent && mcpConfig.trim()) {
      try {
        parsedMcpConfig = JSON.parse(mcpConfig)
        // Adapt MCP config types based on selected agent
        if (parsedMcpConfig && agentName) {
          if (isMcpCapableShellType(agentName)) {
            parsedMcpConfig = adaptMcpConfigForShell(parsedMcpConfig, agentName)
          } else {
            console.warn(`Unknown agent type "${agentName}", skipping MCP config adaptation`)
          }
        }
      } catch {
        toast({
          variant: 'destructive',
          title: t('common:bot.errors.mcp_config_json'),
        })
        return
      }
    }

    setBotSaving(true)
    try {
      if (scope === 'public') {
        // For public scope, use public resource API
        const publicBotData: PublicBotFormData = {
          name: botName.trim(),
          shell_name: agentName.trim(),
          agent_config: parsedAgentConfig as Record<string, unknown>,
          secondary_model_name: primaryModelIsVideo ? selectedSecondaryModel || null : null,
          secondary_model_namespace: selectedSecondaryModelNamespace || 'default',
          system_prompt: isDifyAgent ? '' : prompt.trim() || '',
          mcp_servers: parsedMcpConfig ?? {},
          skills: selectedSkills.length > 0 ? selectedSkills : [],
          skill_refs: buildSkillRefsFromSelection(
            selectedSkills,
            selectedSkillRefs,
            allSkills,
            scope,
            groupName
          ),
          preload_skills: preloadSkills.length > 0 ? preloadSkills : [],
          preload_skill_refs: buildSkillRefsFromSelection(
            preloadSkills,
            selectedSkillRefs,
            allSkills,
            scope,
            groupName
          ),
          namespace: 'default',
          default_knowledge_base_refs: defaultKnowledgeBaseRefs,
        }

        if (editingBotId && editingBotId > 0) {
          const updated = await publicResourceApis.updatePublicBot(editingBotId, publicBotData)
          setBots(prev => prev.map(b => (b.id === editingBotId ? updated : b)))
        } else {
          const created = await publicResourceApis.createPublicBot(publicBotData)
          setBots(prev => [created, ...prev])
        }
      } else {
        // For other scopes, use regular bot API
        const botReq: CreateBotRequest = {
          name: botName.trim(),
          shell_name: agentName.trim(), // Use shell_name instead of shell_type
          agent_config: parsedAgentConfig as Record<string, unknown>,
          model_id: isCustomModel || isDifyAgent ? null : selectedModelId,
          secondary_model_name: primaryModelIsVideo ? selectedSecondaryModel || null : null,
          secondary_model_namespace: selectedSecondaryModelNamespace || 'default',
          secondary_model_id: primaryModelIsVideo ? selectedSecondaryModelId : null,
          system_prompt: isDifyAgent ? '' : prompt.trim() || '', // Clear system_prompt for Dify
          mcp_servers: parsedMcpConfig ?? {},
          default_knowledge_base_refs: defaultKnowledgeBaseRefs,
          skills: selectedSkills.length > 0 ? selectedSkills : [],
          skill_refs: buildSkillRefsFromSelection(
            selectedSkills,
            selectedSkillRefs,
            allSkills,
            scope,
            groupName
          ),
          preload_skills: preloadSkills.length > 0 ? preloadSkills : [],
          preload_skill_refs: buildSkillRefsFromSelection(
            preloadSkills,
            selectedSkillRefs,
            allSkills,
            scope,
            groupName
          ),
          namespace: scope === 'group' && groupName ? groupName : undefined,
          target_group_names: crossNamespaceClone ? [] : targetGroupNames,
        }

        if (editingBotId && editingBotId > 0) {
          // Edit existing bot
          const updated = await botApis.updateBot(
            editingBotId,
            buildUpdate({
              ...botReq,
              team_id: teamId,
              target_group_names: crossNamespaceClone ? [] : targetGroupNames,
            })
          )
          setBots(prev => prev.map(b => (b.id === editingBotId ? updated : b)))
        } else {
          // Create new bot
          const created = await botApis.createBot(botReq)
          setBots(prev => [created, ...prev])
        }
      }
      onClose()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: (error as Error)?.message || t('common:bot.errors.save_failed'),
      })
    } finally {
      setBotSaving(false)
    }
  }
  return (
    <div
      className={`flex flex-col w-full bg-surface rounded-lg px-2 py-4 overflow-hidden ${embedded ? 'h-full min-h-0' : 'min-h-[650px]'}`}
    >
      {/* Top navigation bar */}
      <div className="flex items-center justify-between mb-4 flex-shrink-0">
        {!embedded ? (
          <button
            onClick={handleBack}
            className="flex items-center text-text-muted hover:text-text-primary text-base"
            title={t('common:common.back')}
          >
            <svg
              width="24"
              height="24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="mr-1"
            >
              <path d="M15 6l-6 6 6 6" />
            </svg>
            {t('common:common.back')}
          </button>
        ) : (
          <div /> /* Placeholder for flex spacing */
        )}
        {!hideActions &&
          (readOnly ? (
            <Button onClick={onEditClick} variant="outline">
              <Edit className="mr-2 h-4 w-4" />
              {t('common:actions.edit')}
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              {embedded && onCancelEdit && (
                <Button onClick={onCancelEdit} variant="outline">
                  {t('common:common.cancel')}
                </Button>
              )}
              <Button
                onClick={handleSave}
                disabled={botSaving || targetGroupsLoading || targetGroupsError}
                variant="primary"
                data-testid="save-button"
              >
                {botSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {botSaving ? t('common:actions.saving') : t('common:actions.save')}
              </Button>
              {targetGroupsError && onRetryTargetGroups && (
                <Button
                  onClick={onRetryTargetGroups}
                  variant="outline"
                  data-testid="retry-target-groups-button"
                >
                  {t('common:actions.retry')}
                </Button>
              )}
            </div>
          ))}
      </div>

      {/* Main content area - using vertical layout */}
      <div className="flex flex-col gap-4 flex-1 mx-2 min-h-0 overflow-y-auto">
        <div className={`flex flex-col space-y-3 w-full flex-shrink-0`}>
          {/* Bot Name and Agent in one row */}
          <div className="flex flex-col sm:flex-row gap-3">
            {/* Bot Name */}
            <div className="flex flex-col flex-1">
              <div className="flex items-center mb-1">
                <label className="block text-lg font-semibold text-text-primary">
                  {t('common:bot.name')} <span className="text-red-400">*</span>
                </label>
              </div>
              <Input
                value={botName}
                onChange={e => setBotName(e.target.value)}
                placeholder={t('common:bot.name_placeholder')}
                disabled={readOnly}
                className={`text-base ${readOnly ? 'cursor-not-allowed opacity-70' : ''}`}
              />
            </div>

            {/* Agent */}
            <div className="flex flex-col flex-1">
              <div className="flex items-center mb-1">
                <label className="block text-lg font-semibold text-text-primary">
                  {t('common:bot.agent')} <span className="text-red-400">*</span>
                </label>
                {/* Help Icon */}
                <button
                  type="button"
                  onClick={() => handleOpenShellDocs()}
                  className="ml-2 text-text-muted hover:text-primary transition-colors"
                  title={t('common:bot.view_shell_config_guide')}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-5 w-5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                    />
                  </svg>
                </button>
              </div>
              <Select
                value={agentName}
                onValueChange={value => {
                  if (readOnly) return
                  updateAgentName(value)
                }}
                disabled={loadingShells || readOnly}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder={t('common:bot.agent_select')} />
                </SelectTrigger>
                <SelectContent>
                  {shells.map(shell => (
                    <SelectItem key={`${shell.name}-${shell.type}`} value={shell.name}>
                      {shell.displayName || shell.name}
                      {shell.type === 'user' && (
                        <span className="ml-1 text-xs text-text-muted">
                          [{t('common:bot.custom_shell', '自定义')}]
                        </span>
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Conditional rendering based on agent type */}
          {isDifyAgent ? (
            /* Dify Mode: Show specialized Dify configuration */
            <DifyBotConfig
              agentConfig={agentConfig}
              onAgentConfigChange={setAgentConfig}
              toast={toast}
              readOnly={readOnly}
            />
          ) : (
            /* Normal Mode: Show standard configuration options */
            <>
              {routingFields ?? (
                <>
                  {/* Agent Config - Default Model label row, then selector + switch row */}
                  <div className="flex flex-col">
                    <div className="mb-1">
                      <div className="flex items-center">
                        <label className="block text-lg font-semibold text-text-primary">
                          {showVideoPrimaryControls
                            ? t('settings:team.simple.core.video_model_label')
                            : t('common:bot.agent_config')}
                        </label>
                        <button
                          type="button"
                          onClick={() => handleOpenModelDocs()}
                          className="ml-2 text-text-muted hover:text-primary transition-colors"
                          title={t('common:bot.view_model_config_guide')}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            className="h-5 w-5"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                            />
                          </svg>
                        </button>
                      </div>
                      {showVideoPrimaryControls && (
                        <p className="mt-0.5 text-xs text-text-muted">
                          {t('settings:team.simple.core.video_model_description')}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="flex-1">
                        <GroupedModelSelect
                          models={primaryModels}
                          selectedModel={selectedModelObject}
                          selectedSpecialKey={
                            selectedModelObject || videoPrimaryRequired ? null : '__none__'
                          }
                          specialOptions={videoPrimaryRequired ? [] : noModelOption}
                          labels={modelCascadeLabels}
                          onSelectModel={model => {
                            modelSelectionChanged.current.primary = true
                            setSelectedModel(model.name)
                            setSelectedModelType(model.type)
                            setSelectedModelNamespace(model.namespace || 'default')
                            setSelectedModelId(model.id ?? null)
                            if (model.modelCategoryType !== 'video') {
                              modelSelectionChanged.current.secondary = true
                              setSelectedSecondaryModel('')
                              setSelectedSecondaryModelType(undefined)
                              setSelectedSecondaryModelNamespace(undefined)
                              setSelectedSecondaryModelId(null)
                            }
                          }}
                          onSelectSpecialOption={() => {
                            modelSelectionChanged.current = { primary: true, secondary: true }
                            setSelectedModel('')
                            setSelectedModelType(undefined)
                            setSelectedModelNamespace(undefined)
                            setSelectedModelId(null)
                            setSelectedSecondaryModel('')
                            setSelectedSecondaryModelType(undefined)
                            setSelectedSecondaryModelNamespace(undefined)
                            setSelectedSecondaryModelId(null)
                          }}
                          placeholder={
                            !agentName
                              ? t('common:bot.select_executor_first')
                              : t('common:bot.model_select')
                          }
                          disabled={loadingModels || !agentName || readOnly}
                          dataTestId="bot-default-model-select"
                          getModelKey={model =>
                            `${model.name}:${model.type}:${model.namespace || 'default'}`
                          }
                          renderModelBadges={model =>
                            model.type === 'public' ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-text-muted">
                                {t('common:bot.public_model', '公共')}
                              </span>
                            ) : null
                          }
                        />
                      </div>
                      {/* Restrict Models Switch */}
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        <span className="text-sm text-text-secondary whitespace-nowrap">
                          {t('settings:bot.allowed_models.label')}
                        </span>
                        <Switch
                          checked={restrictModels}
                          disabled={readOnly}
                          onCheckedChange={(checked: boolean) => {
                            if (readOnly) return
                            setRestrictModels(checked)
                            if (!checked) {
                              setAllowedModels([])
                            } else {
                              // Rule A: When enabling restrict, clear selectedModel if not in allowedModels
                              if (selectedModel && allowedModels.length > 0) {
                                const isInAllowed = allowedModels.some(
                                  m => m.name === selectedModel
                                )
                                if (!isInAllowed) {
                                  setSelectedModel('')
                                  setSelectedModelType(undefined)
                                  setSelectedModelNamespace(undefined)
                                }
                              }
                            }
                          }}
                        />
                      </div>
                    </div>

                    {/* Allowed Models multi-select - shown when restrictModels is on */}
                    {restrictModels && (
                      <div className="mt-1">
                        <p className="text-xs text-text-muted mb-2">
                          {t('settings:bot.allowed_models.description')}
                        </p>
                        <GroupedModelSelect
                          models={selectableAllowedModels}
                          selectedModel={null}
                          labels={modelCascadeLabels}
                          onSelectModel={model => {
                            setAllowedModels([
                              ...allowedModels,
                              {
                                name: model.name,
                                type: (model.type as AllowedModelRef['type']) || 'public',
                                namespace: model.namespace || 'default',
                              },
                            ])
                          }}
                          disabled={readOnly || loadingModels || !agentName}
                          placeholder={t('settings:bot.allowed_models.placeholder')}
                          dataTestId="bot-allowed-model-select"
                          getModelKey={model =>
                            `${model.name}:${model.type}:${model.namespace || 'default'}`
                          }
                          renderModelBadges={model =>
                            model.type === 'public' ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-text-muted">
                                {t('common:bot.public_model', '公共')}
                              </span>
                            ) : null
                          }
                        />
                        {allowedModels.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5 mt-2">
                            {allowedModels.map(m => {
                              const modelInfo = models.find(model => model.name === m.name)
                              return (
                                <div
                                  key={m.name}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-sm bg-muted"
                                >
                                  <span>{modelInfo?.displayName || m.name}</span>
                                  {!readOnly && (
                                    <button
                                      onClick={() => {
                                        setAllowedModels(
                                          allowedModels.filter(x => x.name !== m.name)
                                        )
                                        // Rule B: If removed model is the current default, clear selectedModel
                                        if (selectedModel === m.name) {
                                          setSelectedModel('')
                                          setSelectedModelType(undefined)
                                          setSelectedModelNamespace(undefined)
                                        }
                                      }}
                                      className="text-text-muted hover:text-text-primary"
                                    >
                                      <XIcon className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        ) : (
                          <p className="text-xs text-text-muted mt-2">
                            {t('settings:bot.allowed_models.empty')}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {showVideoPrimaryControls && (
                    <div className="flex flex-col">
                      <div className="mb-1">
                        <label className="block text-base font-medium text-text-primary">
                          {t('settings:team.simple.core.secondary_llm_model_label')}
                          <span className="ml-1 text-red-400">*</span>
                        </label>
                        <p className="mt-0.5 text-xs text-text-muted">
                          {t('settings:team.simple.core.secondary_llm_model_description')}
                        </p>
                      </div>
                      <GroupedModelSelect
                        models={secondaryModels}
                        selectedModel={selectedSecondaryModelObject}
                        selectedSpecialKey={null}
                        specialOptions={[]}
                        labels={modelCascadeLabels}
                        onSelectModel={model => {
                          modelSelectionChanged.current.secondary = true
                          setSelectedSecondaryModel(model.name)
                          setSelectedSecondaryModelType(model.type)
                          setSelectedSecondaryModelNamespace(model.namespace || 'default')
                          setSelectedSecondaryModelId(model.id ?? null)
                        }}
                        onSelectSpecialOption={() => {
                          modelSelectionChanged.current.secondary = true
                          setSelectedSecondaryModel('')
                          setSelectedSecondaryModelType(undefined)
                          setSelectedSecondaryModelNamespace(undefined)
                          setSelectedSecondaryModelId(null)
                        }}
                        placeholder={t('settings:bot.secondary_llm_model_placeholder')}
                        disabled={loadingModels || !agentName || readOnly}
                        dataTestId="bot-secondary-model-select"
                        getModelKey={model =>
                          `${model.name}:${model.type}:${model.namespace || 'default'}`
                        }
                        renderModelBadges={model =>
                          model.type === 'public' ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-text-muted">
                              {t('common:bot.public_model', '公共')}
                            </span>
                          ) : null
                        }
                      />
                    </div>
                  )}
                </>
              )}
              {/* Skills Selection */}
              {supportsSkills && (
                <div className="flex flex-col">
                  <div className="flex items-center justify-between mb-1">
                    <div className="flex items-center">
                      <label className="block text-base font-medium text-text-primary">
                        {t('common:skills.skills_section')}
                      </label>
                      <span className="text-xs text-text-muted ml-2">
                        {t('common:skills.skills_optional')}
                      </span>
                      {/* Help Icon for Skills */}
                      <a
                        href="https://www.claude.com/blog/skills"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ml-2 text-text-muted hover:text-primary transition-colors"
                        title="Learn more about Claude Skills"
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          className="h-5 w-5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                          />
                        </svg>
                      </a>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setSkillManagementModalOpen(true)}
                      className="text-xs"
                    >
                      <SettingsIcon className="w-3 h-3 mr-1" />
                      {t('common:skills.manage_skills_button')}
                    </Button>
                  </div>
                  <div className="bg-base rounded-md p-2 min-h-[80px]">
                    {skillsError ? (
                      <Button variant="ghost" data-testid="bot-skills-retry" onClick={reloadSkills}>
                        {t('common:skills.loading_failed')} · {t('common:actions.retry')}
                      </Button>
                    ) : null}
                    {loadingSkills && (
                      <div className="text-sm text-text-muted">
                        {t('common:skills.loading_skills')}
                      </div>
                    )}
                    {!loadingSkills &&
                      !skillsError &&
                      availableSkills.length === 0 &&
                      selectedSkills.length === 0 && (
                        <div className="text-sm text-text-muted">
                          {t('common:skills.no_skills_available')}
                        </div>
                      )}
                    {(availableSkills.length > 0 || selectedSkills.length > 0) && (
                      <div className="space-y-2">
                        {availableSkills.length > 0 && (
                          <RichSkillSelector
                            skills={availableSkills}
                            selectedSkillNames={selectedSkills}
                            onSelectSkill={skill => {
                              if (readOnly) return
                              if (skill && !selectedSkills.includes(skill.name)) {
                                setSelectedSkills([...selectedSkills, skill.name])
                                setSelectedSkillRefs(prev => ({
                                  ...prev,
                                  [skill.name]: {
                                    skill_id: skill.id,
                                    namespace: skill.namespace || 'default',
                                    is_public: skill.is_public || false,
                                  },
                                }))
                              }
                            }}
                            placeholder={t('common:skills.select_skill_to_add')}
                            disabled={readOnly}
                            readOnly={readOnly}
                          />
                        )}

                        {selectedSkills.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {selectedSkills.map(skillName => {
                              const skillRef = selectedSkillRefs[skillName]
                              const skill =
                                allSkills.find(s => s.id === skillRef?.skill_id) ||
                                allSkills.find(s => s.name === skillName)
                              const isPreloaded = preloadSkills.includes(skillName)
                              // All skills can be preloaded when shell supports it
                              const canPreload = supportsPreloadSkills
                              return (
                                <div
                                  key={skillName}
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-sm ${
                                    isPreloaded && canPreload
                                      ? 'bg-primary/10 border border-primary'
                                      : 'bg-muted'
                                  }`}
                                >
                                  {canPreload && (
                                    <input
                                      type="checkbox"
                                      checked={isPreloaded}
                                      onChange={e => {
                                        if (readOnly) return
                                        if (e.target.checked) {
                                          setPreloadSkills([...preloadSkills, skillName])
                                        } else {
                                          setPreloadSkills(
                                            preloadSkills.filter(s => s !== skillName)
                                          )
                                        }
                                      }}
                                      disabled={readOnly}
                                      title={t('common:skills.preload_skills_section')}
                                      className={`w-3.5 h-3.5 rounded border-border text-primary focus:ring-primary ${readOnly ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
                                    />
                                  )}
                                  <span
                                    className={
                                      isPreloaded && canPreload ? 'text-primary' : undefined
                                    }
                                  >
                                    {skill?.displayName || skillName}
                                  </span>
                                  <button
                                    onClick={() => {
                                      if (readOnly) return
                                      setSelectedSkills(selectedSkills.filter(s => s !== skillName))
                                      setSelectedSkillRefs(prev => {
                                        const next = { ...prev }
                                        delete next[skillName]
                                        return next
                                      })
                                      // Also remove from preload if it was preloaded
                                      if (isPreloaded) {
                                        setPreloadSkills(preloadSkills.filter(s => s !== skillName))
                                      }
                                    }}
                                    disabled={readOnly}
                                    className={`text-text-muted hover:text-text-primary ${readOnly ? 'cursor-not-allowed opacity-50' : ''}`}
                                  >
                                    <XIcon className="w-3 h-3" />
                                  </button>
                                </div>
                              )
                            })}
                          </div>
                        )}

                        {/* Preload hint - show when supportsPreloadSkills and there are selected skills */}
                        {supportsPreloadSkills && selectedSkills.length > 0 && (
                          <div className="text-xs text-text-muted">
                            {t('common:skills.preload_hint')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {!isDifyAgent && (
                <div className="flex flex-col">
                  <div className="flex items-center justify-between mb-1">
                    <div className="flex items-center">
                      <label className="block text-base font-medium text-text-primary">
                        {t('common:bot.default_knowledge_bases')}
                      </label>
                      <span className="text-xs text-text-muted ml-2">
                        {t('common:bot.default_knowledge_bases_optional')}
                      </span>
                    </div>
                  </div>
                  <div className="bg-base rounded-md p-2 min-h-[80px]">
                    <KnowledgeBaseMultiSelector
                      value={defaultKnowledgeBaseRefs}
                      onChange={setDefaultKnowledgeBaseRefs}
                      disabled={readOnly}
                      allowedSources={
                        scope === 'public'
                          ? ['organization']
                          : scope === 'group'
                            ? groupName
                              ? ['group', 'organization']
                              : ['organization']
                            : ['personal', 'group', 'organization']
                      }
                      allowedGroupNamespaces={
                        scope === 'group' && groupName ? [groupName] : undefined
                      }
                    />
                  </div>
                </div>
              )}

              {/* MCP Config */}
              <McpConfigSection
                mcpConfig={mcpConfig}
                onMcpConfigChange={setMcpConfig}
                agentType={mcpAgentType}
                readOnly={readOnly}
                toast={toast}
              />
            </>
          )}
        </div>

        {/* Prompt area - below the config section */}
        {!isDifyAgent && (
          <div className="w-full flex flex-col min-h-0">
            <div className="mb-1 flex-shrink-0">
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <label className="block text-base font-medium text-text-primary">
                    {t('common:bot.prompt')}
                  </label>
                  <span className="text-xs text-text-muted ml-2">AI prompt</span>
                </div>
                {/* Fine-tune button */}
                {!readOnly && prompt.trim() && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setPromptFineTuneOpen(true)}
                    className="text-xs gap-1.5"
                  >
                    <Wand2 className="w-3.5 h-3.5" />
                    {t('common:bot.fine_tune_prompt')}
                  </Button>
                )}
              </div>
            </div>

            {/* textarea occupies all space in the second row */}
            <Textarea
              value={prompt}
              onChange={e => {
                if (readOnly) return
                setPrompt(e.target.value)
              }}
              disabled={readOnly}
              placeholder={t('common:bot.prompt_placeholder')}
              className={`text-base resize-y custom-scrollbar min-h-[200px] flex-grow ${readOnly ? 'cursor-not-allowed opacity-70' : ''}`}
            />
          </div>
        )}
      </div>

      {/* Skill Management Modal */}
      <SkillManagementModal
        open={skillManagementModalOpen}
        onClose={() => setSkillManagementModalOpen(false)}
        scope={scope}
        groupName={groupName}
        onSkillsChange={reloadSkills}
      />

      {/* Prompt Fine-tune Dialog */}
      <PromptFineTuneDialog
        open={promptFineTuneOpen}
        onOpenChange={setPromptFineTuneOpen}
        initialPrompt={prompt}
        onSave={newPrompt => {
          setPrompt(newPrompt)
        }}
        modelName={selectedModel}
      />

      {/* Mobile responsive styles */}
      <style
        dangerouslySetInnerHTML={{
          __html: `
          @media (max-width: 640px) {
            /* Mobile specific optimizations */
            .flex.flex-col.w-full.bg-surface.rounded-lg {
              padding: 0.5rem !important;
              border-radius: 0.5rem !important;
              max-width: 100vw !important;
              overflow-x: hidden !important;
              height: 100vh !important;
              min-height: 100vh !important;
              max-height: 100vh !important;
            }

            /* Prevent horizontal scroll on mobile */
            body, html {
              overflow-x: hidden !important;
            }

            /* Ensure container doesn't cause horizontal scroll */
            .max-w-full {
              max-width: 100vw !important;
              overflow-x: hidden !important;
            }

            .overflow-hidden {
              overflow-x: hidden !important;
              overflow-y: auto !important;
            }

            /* Fix main container height on mobile */
            .flex.flex-col.w-full.bg-surface.rounded-lg {
              height: 100vh !important;
              min-height: 100vh !important;
            }

            /* Fix content area to fill remaining height */
            .flex.flex-col.lg\\:flex-row.gap-4.flex-grow.mx-2.min-h-0.overflow-hidden {
              height: calc(100vh - 120px) !important;
              min-height: calc(100vh - 120px) !important;
            }

            /* Adjust input and textarea sizes for mobile */
            input[type="text"] {
              font-size: 16px !important;
              padding: 0.75rem 1rem !important;
              height: auto !important;
              max-width: 100% !important;
              box-sizing: border-box !important;
            }

            textarea {
              font-size: 16px !important;
              padding: 0.75rem 1rem !important;
              min-height: 150px !important;
              max-width: 100% !important;
              box-sizing: border-box !important;
              resize: vertical !important;
              white-space: pre-wrap !important;
              word-wrap: break-word !important;
            }

            /* Adjust button sizes */
            .ant-btn {
              min-height: 40px !important;
              font-size: 14px !important;
              max-width: 100% !important;
              white-space: nowrap !important;
              overflow: hidden !important;
              text-overflow: ellipsis !important;
            }

            /* Adjust select component */
            .ant-select {
              max-width: 100% !important;
            }

            .ant-select-selector {
              min-height: 40px !important;
              font-size: 16px !important;
              max-width: 100% !important;
              box-sizing: border-box !important;
            }

            .ant-select-dropdown {
              max-width: 90vw !important;
              min-width: 200px !important;
            }

            /* Adjust labels */
            label {
              font-size: 16px !important;
              max-width: 100% !important;
              word-wrap: break-word !important;
            }

            /* Reduce spacing on mobile */
            .space-y-3 > * + * {
              margin-top: 0.75rem !important;
            }

            /* Fix overflow issues */
            .overflow-y-auto {
              overflow-x: hidden !important;
              overflow-y: auto !important;
            }

            /* Fix flex container overflow */
            .flex.flex-col {
              min-width: 0 !important;
              max-width: 100% !important;
            }

            .flex-grow {
              min-width: 0 !important;
              max-width: 100% !important;
              flex: 1 !important;
            }

            /* Fix grid and layout overflow */
            .grid {
              max-width: 100% !important;
              overflow-x: hidden !important;
            }

            /* Fix text overflow in containers */
            .truncate {
              overflow: hidden !important;
              text-overflow: ellipsis !important;
              white-space: nowrap !important;
              max-width: 100% !important;
            }

            /* Fix long text in tooltips */
            .ant-tooltip-inner {
              max-width: 80vw !important;
              word-wrap: break-word !important;
              white-space: normal !important;
            }
          }
        `,
        }}
      />
    </div>
  )
}

const BotEdit = forwardRef(BotEditInner)

export default BotEdit

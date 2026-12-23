import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { StandInExecutorApi } from '@/api/standIn'
import {
  conversationExecutionTool,
  conversationExecutionToolLabel,
  conversationExecutionTools,
  modelForNewChatToolSwitch,
  type ConversationExecutionTool,
  type ConversationToolInstance,
} from '@/features/workbench/runtimeModelSelection'
import type { UnifiedModel } from '@/types/api'

const EMPTY_MODELS: UnifiedModel[] = []
const EMPTY_TOOLS: ConversationExecutionTool[] = []
const EMPTY_TOOL_INDEX = new Map<string, ConversationExecutionTool>()

export interface ConversationToolCatalogState {
  instances: ConversationToolInstance[] | undefined
  failed: boolean
  reload: () => void
  refreshInventory: (() => void) | undefined
}

export function useConversationToolCatalog(
  deviceId: string | null | undefined,
  readCatalog: StandInExecutorApi['catalog'] | undefined,
  enabled: boolean
): ConversationToolCatalogState {
  const resource = useMemo(
    () =>
      createAsyncResource(
        'workbench/conversation-tool-catalog',
        async () =>
          deviceId && readCatalog
            ? ((await readCatalog(deviceId, { inventoryOnly: true })).provider_instances ?? [])
            : [],
        { refreshOnSubscribe: true }
      ),
    [deviceId, readCatalog]
  )
  const snapshot = useSyncExternalStore(
    enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot
  )
  const reload = useCallback(() => {
    void resource.reload()
  }, [resource])
  return {
    instances: snapshot.data,
    failed: snapshot.status === 'error',
    reload,
    refreshInventory: enabled && snapshot.status !== 'loading' ? reload : undefined,
  }
}

export interface UseConversationToolSelectionOptions {
  enabled: boolean
  catalogEnabled: boolean
  canSwitchTools: boolean
  scopeKey: string
  ownershipKey: string
  deviceId: string | null | undefined
  readCatalog: StandInExecutorApi['catalog'] | undefined
  providerInstances?: ConversationToolInstance[]
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  boundToolId?: string
  fallbackSelectedModel?: UnifiedModel | null
  onSelectModel: (model: UnifiedModel | null) => void
}

export interface ConversationToolSelectionResult {
  conversationTools: ConversationExecutionTool[]
  conversationTool: ConversationExecutionTool | undefined
  selectedToolId: string | undefined
  conversationToolLabel: string | undefined
  unavailableDraftTool: boolean
  requiresToolSelection: boolean
  showToolRequiredModelOverride: boolean
  catalogError: boolean
  retryCatalog: () => void
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  chooseConversationTool: (tool: ConversationExecutionTool) => void
  setToolMenuOpen: (open: boolean) => void
}

export function useConversationToolSelection({
  enabled,
  catalogEnabled,
  canSwitchTools,
  scopeKey,
  ownershipKey,
  deviceId,
  readCatalog,
  providerInstances,
  models,
  selectedModel,
  boundToolId,
  fallbackSelectedModel = null,
  onSelectModel,
}: UseConversationToolSelectionOptions): ConversationToolSelectionResult {
  const [toolChoice, setToolChoice] = useState<{ scope: string; id: string } | null>(null)
  const [toolMenuOpen, setToolMenuOpen] = useState(false)
  const modelTool = conversationExecutionTool(selectedModel)
  const draftToolId =
    canSwitchTools && toolChoice?.scope === scopeKey ? toolChoice.id : modelTool?.id
  const catalog = useConversationToolCatalog(
    deviceId,
    readCatalog,
    enabled && providerInstances === undefined && (catalogEnabled || toolMenuOpen)
  )
  const effectiveInstances = providerInstances ?? catalog.instances
  const { toolIndex, conversationTools, hasSelectableTools } = useMemo(() => {
    if (!enabled) {
      return {
        toolIndex: EMPTY_TOOL_INDEX,
        conversationTools: EMPTY_TOOLS,
        hasSelectableTools: false,
      }
    }
    const tools = conversationExecutionTools(models, effectiveInstances ?? [], canSwitchTools)
    const list = [...tools.values()]
    let hasSelectable = false
    if (canSwitchTools) {
      for (const tool of list) {
        if (tool.preferredModel) {
          hasSelectable = true
          break
        }
      }
    }
    return { toolIndex: tools, conversationTools: list, hasSelectableTools: hasSelectable }
  }, [enabled, models, effectiveInstances, canSwitchTools])
  const selectedToolId = boundToolId ?? draftToolId
  const conversationTool = selectedToolId ? toolIndex.get(selectedToolId) : undefined
  const unavailableDraftTool = Boolean(
    enabled &&
    canSwitchTools &&
    selectedToolId &&
    (!conversationTool || conversationTool.available === false)
  )
  const requiresToolSelection = Boolean(
    enabled && canSwitchTools && (!selectedToolId || unavailableDraftTool)
  )
  const showToolRequiredModelOverride = Boolean(requiresToolSelection && hasSelectableTools)
  const conversationToolLabel = unavailableDraftTool
    ? undefined
    : conversationExecutionToolLabel(selectedToolId, conversationTool, modelTool)
  const filterActive = enabled && Boolean(selectedToolId)
  const filteredModels = filterActive
    ? unavailableDraftTool
      ? EMPTY_MODELS
      : (conversationTool?.models ?? EMPTY_MODELS)
    : models
  const filteredSelectedModel = filterActive
    ? unavailableDraftTool
      ? null
      : modelTool?.id === selectedToolId
        ? selectedModel
        : fallbackSelectedModel
    : selectedModel

  const chooseConversationTool = useCallback(
    (tool: ConversationExecutionTool) => {
      setToolChoice({ scope: scopeKey, id: tool.id })
      if (tool.id !== modelTool?.id && tool.preferredModel) {
        onSelectModel(modelForNewChatToolSwitch(ownershipKey, selectedModel, tool))
      }
    },
    [modelTool?.id, onSelectModel, ownershipKey, scopeKey, selectedModel]
  )
  const { failed: catalogFailed, reload: reloadCatalog } = catalog
  const handleToolMenuOpenChange = useCallback(
    (open: boolean) => {
      setToolMenuOpen(open)
      if (open && catalogFailed) {
        reloadCatalog()
      }
    },
    [catalogFailed, reloadCatalog]
  )

  return {
    conversationTools,
    conversationTool,
    selectedToolId,
    conversationToolLabel,
    unavailableDraftTool,
    requiresToolSelection,
    showToolRequiredModelOverride,
    catalogError: catalog.failed,
    retryCatalog: catalog.reload,
    models: filteredModels,
    selectedModel: filteredSelectedModel,
    chooseConversationTool,
    setToolMenuOpen: handleToolMenuOpenChange,
  }
}

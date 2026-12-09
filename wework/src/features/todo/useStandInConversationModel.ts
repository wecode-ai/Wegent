import { useMemo, useState } from 'react'
import { modelFromTaskSnapshot } from '@wegent/chat-core/runtime-model-selection'
import { runnerModelKey, type WorkspaceStandInSettings } from '@wegent/collaboration'
import {
  getDefaultModelOptions,
  inferModelFamily,
  modelSelectionKey,
  normalizeModelOptionAliases,
  normalizeModelOptions,
} from '@wegent/collaboration/controls/model-ui'
import type { ConversationModelControls } from '@/components/layout/workspace-panels/conversationModelControls'
import { createModelSelectionIndex } from '@/features/workbench/runtimeContextUsage'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'
import { useStandInModels } from './useStandInModels'

const CONVERSATION_BEHAVIORAL_OPTIONS = [
  'reasoning',
  'speed',
  'summary',
  'collaborationMode',
  'permissionMode',
] as const

export interface StandInConversationPersistedModel {
  conversationKey: string
  selection?: ModelSelectionConfig | null
}

export function useStandInConversationModel(
  services: WorkbenchServices | undefined,
  settings: WorkspaceStandInSettings,
  active = true,
  persisted?: StandInConversationPersistedModel
): ConversationModelControls & { refreshModelCatalog(): void } {
  const persistedSelection = persisted?.selection
  const persistedModelName = persistedSelection?.modelName?.trim() || null
  const catalogSettings = persistedModelName
    ? { ...settings, model: undefined, modelOptions: undefined }
    : settings
  // Stand-in conversations require the Codex approval path. Other profile uses
  // retain their saved runtime catalog through useStandInModels's default.
  const catalog = useStandInModels(services, catalogSettings, 'codex', active)
  const catalogIndex = useMemo(() => {
    const byKey = new Map<string, UnifiedModel>()
    for (const candidate of catalog.models) {
      const selectionKey = modelSelectionKey(candidate)
      if (!byKey.has(selectionKey)) byKey.set(selectionKey, candidate)
    }
    return {
      selection: createModelSelectionIndex(catalog.models),
      byKey,
    }
  }, [catalog.models])
  const matchedPersistedModel = persistedModelName
    ? catalogIndex.selection.find(persistedSelection)
    : null
  const persistedFallbackModel = persistedModelName
    ? (modelFromTaskSnapshot(persistedSelection) ?? {
        name: persistedModelName,
        displayName: persistedModelName,
        modelId: persistedModelName,
        type: persistedSelection?.modelType ?? ('runtime' as const),
      })
    : null
  const baseModel = persistedModelName
    ? (matchedPersistedModel ?? persistedFallbackModel)
    : catalog.selectedModel
  const persistedBehavioralOptions = persistedSelection?.options
    ? conversationBehavioralOptions(persistedSelection.options)
    : {}
  const savedOptions = persistedModelName
    ? persistedBehavioralOptions
    : {
        ...standInModelOptions(settings.modelOptions ?? {}),
        ...persistedBehavioralOptions,
      }
  const inheritedOptions = {
    ...(baseModel ? getDefaultModelOptions(baseModel) : {}),
    ...savedOptions,
  }
  // Persisted-conversation overrides stay scoped to [device, conversation] so delayed writebacks
  // from an earlier send never discard a newer local model or option edit. Profile-backed chats
  // still reset immediately when saved profile settings change.
  const key = persisted
    ? JSON.stringify([settings.executionDeviceId, 'conversation', persisted.conversationKey])
    : JSON.stringify([
        settings.executionDeviceId,
        settings.model ? runnerModelKey(settings.model) : null,
        Object.entries(savedOptions).sort(([a], [b]) => a.localeCompare(b)),
      ])
  const [override, setOverride] = useState<{
    key: string
    model?: UnifiedModel | null
    options: ModelOptions
  } | null>(null)
  if (override && override.key !== key) setOverride(null)
  // A saved model change takes effect in this render, before another message can be sent.
  const selection = override?.key === key ? override : null
  const usingPersistedModel = selection?.model === undefined && Boolean(persistedModelName)
  const requestedModel = selection?.model === undefined ? baseModel : selection.model
  // When a saved selection's identity does not match any catalog entry, keep the synthesized
  // placeholder unavailable rather than re-matching its stripped key against another provider.
  const model = usingPersistedModel
    ? (matchedPersistedModel ?? persistedFallbackModel)
    : requestedModel
      ? (catalogIndex.byKey.get(modelSelectionKey(requestedModel)) ?? requestedModel)
      : null
  const selectedIdentity =
    usingPersistedModel && !matchedPersistedModel ? null : catalog.resolve(model)
  const loading =
    usingPersistedModel && !matchedPersistedModel
      ? persistedSelection?.modelType === 'runtime'
        ? catalog.isSourceLoading('native')
        : persistedSelection?.modelType
          ? catalog.isSourceLoading('cloud')
          : catalog.isSourceLoading('native') || catalog.isSourceLoading('cloud')
      : catalog.isLoadingModel(model)
  const unsupported = (selectedIdentity?.runtime ?? model?.runtime?.family) === 'claude_code'
  const options =
    selection?.model === undefined
      ? { ...inheritedOptions, ...selection?.options }
      : selection.options
  const select = (model: UnifiedModel | null, options: ModelOptions) =>
    setOverride({ key, model, options })
  return {
    models: catalog.models,
    findModel: catalogIndex.selection.find,
    selectedModel: model,
    selectedModelOptions: options,
    loading,
    unavailable: unsupported || (!loading && !selectedIdentity),
    error: catalog.error,
    refreshModelCatalog: catalog.refresh,
    unavailableReason: unsupported ? 'conversation_runtime_unsupported' : undefined,
    onModelSelectorOpenChange: open => {
      if (open) catalog.refresh()
    },
    setSelectedModel: next =>
      select(
        next,
        next && model && inferModelFamily(next) === inferModelFamily(model)
          ? normalizeModelOptions(next, options)
          : next
            ? getDefaultModelOptions(next)
            : {}
      ),
    setSelectedModelAndOptions: select,
    setSelectedModelOption: (optionId, value) =>
      setOverride(current => ({
        key,
        // Option edits keep inheriting the model instead of capturing a loading placeholder.
        model: current?.key === key ? current.model : undefined,
        options: { ...(current?.key === key ? current.options : {}), [optionId]: value },
      })),
  }
}

function conversationBehavioralOptions(options: ModelOptions): ModelOptions {
  const canonical = standInModelOptions(options)
  const preserved: ModelOptions = {}
  for (const key of CONVERSATION_BEHAVIORAL_OPTIONS) {
    if (canonical[key]) preserved[key] = canonical[key]
  }
  return preserved
}

export function standInModelOptions(options: ModelOptions): ModelOptions {
  const canonical = { ...options }
  // Match the Executor's saved-option keys without changing ordinary chat selection.
  for (const [alias, key] of [
    ['reasoningEffort', 'reasoning'],
    ['serviceTier', 'speed'],
    ['service_tier', 'speed'],
    ['permission_mode', 'permissionMode'],
    ['collaboration_mode', 'collaborationMode'],
  ]) {
    if (canonical[alias] !== undefined) {
      if (canonical[key] === undefined) canonical[key] = canonical[alias]
      delete canonical[alias]
    }
  }
  return normalizeModelOptionAliases(canonical)
}

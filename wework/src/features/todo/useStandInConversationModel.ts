import { useMemo, useState } from 'react'
import { modelFromTaskSnapshot } from '@wegent/chat-core/runtime-model-selection'
import {
  runnerModelKey,
  type RunnerModelIdentity,
  type WorkspaceStandInSettings,
} from '@wegent/collaboration'
import {
  getDefaultModelOptions,
  inferModelFamily,
  normalizeModelOptionAliases,
  normalizeModelOptions,
} from '@wegent/collaboration/controls/model-ui'
import type { ConversationModelControls } from '@/components/layout/workspace-panels/conversationModelControls'
import { createModelSelectionIndex } from '@/features/workbench/runtimeContextUsage'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'
import { useStandInModels } from './useStandInModels'

const selectionIndexes = new WeakMap<UnifiedModel[], ReturnType<typeof createModelSelectionIndex>>()

function selectionIndex(models: UnifiedModel[]) {
  const cached = selectionIndexes.get(models)
  if (cached) return cached
  const index = createModelSelectionIndex(models)
  selectionIndexes.set(models, index)
  return index
}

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
  persisted?: StandInConversationPersistedModel,
  boundProvider: string | null = null,
  boundRuntime?: RunnerModelIdentity['runtime']
): ConversationModelControls & {
  refreshModelCatalog(): void
  retryCatalog(): void
  selectedIdentity: RunnerModelIdentity | null
  /** Nothing was remembered or chosen, so the shown model is only the catalog default. */
  usesDefaultModel: boolean
} {
  const persistedSelection = persisted?.selection
  const persistedModelName = persistedSelection?.modelName?.trim() || null
  const catalogSettings = persistedModelName
    ? { ...settings, model: undefined, modelOptions: undefined }
    : settings
  const catalog = useStandInModels(
    services,
    catalogSettings,
    active,
    undefined,
    persistedSelection?.options?.providerInstanceId ?? boundProvider,
    boundRuntime
  )
  const catalogIndex = useMemo(() => selectionIndex(catalog.models), [catalog.models])
  const matchedPersistedModel = persistedModelName ? catalogIndex.find(persistedSelection) : null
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
    ...(persistedModelName ? savedOptions : standInPickerOptions(baseModel, savedOptions)),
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
      ? catalog.displayModel(requestedModel)
      : null
  const loading =
    usingPersistedModel && !matchedPersistedModel
      ? persistedSelection?.modelType === 'runtime'
        ? catalog.isSourceLoading('native')
        : persistedSelection?.modelType
          ? catalog.isSourceLoading('cloud')
          : catalog.isSourceLoading('native') || catalog.isSourceLoading('cloud')
      : catalog.isLoadingModel(model)
  const options =
    selection?.model === undefined
      ? { ...inheritedOptions, ...selection?.options }
      : selection.options
  const selectedIdentity =
    usingPersistedModel && !matchedPersistedModel
      ? null
      : catalog.resolve(model, selection || usingPersistedModel ? options : undefined)
  const select = (model: UnifiedModel | null, options: ModelOptions) =>
    setOverride({ key, model, options })
  return {
    models: catalog.models,
    findModel: catalogIndex.find,
    selectedModel: model,
    selectedIdentity,
    usesDefaultModel: !selection && !persistedModelName && !settings.model,
    selectedModelOptions: options,
    loading,
    unavailable: !loading && !selectedIdentity,
    error: catalog.error,
    refreshModelCatalog: catalog.refresh,
    retryCatalog: catalog.retryCatalog,
    onModelSelectorOpenChange: open => {
      if (open) catalog.openPicker(!selectedIdentity || selectedIdentity.source === 'cloud')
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

export function standInPickerOptions(
  model: UnifiedModel | null,
  options: ModelOptions
): ModelOptions {
  const saved = standInModelOptions(options)
  const variant = model?.config?.providerModelByReasoning
  const reasoning = variant && model ? getDefaultModelOptions(model).reasoning : undefined
  return reasoning ? { ...saved, reasoning } : saved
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

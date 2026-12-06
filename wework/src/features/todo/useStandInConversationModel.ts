import { useState } from 'react'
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
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { ModelOptions, UnifiedModel } from '@/types/api'
import { useStandInModels } from './useStandInModels'

export function useStandInConversationModel(
  services: WorkbenchServices | undefined,
  settings: WorkspaceStandInSettings,
  active = true
): ConversationModelControls & {
  refreshModelCatalog(): void
  selectedIdentity: RunnerModelIdentity | null
} {
  const catalog = useStandInModels(services, settings, active)
  const savedOptions = standInModelOptions(settings.modelOptions ?? {})
  const inheritedOptions = {
    ...(catalog.selectedModel ? getDefaultModelOptions(catalog.selectedModel) : {}),
    ...standInPickerOptions(catalog.selectedModel, savedOptions),
  }
  // Late catalog defaults must not reset an explicit choice in this conversation.
  const key = JSON.stringify([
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
  const requestedModel = selection?.model === undefined ? catalog.selectedModel : selection.model
  const model = requestedModel ? catalog.displayModel(requestedModel) : null
  const loading = catalog.isLoadingModel(model)
  const options =
    selection?.model === undefined
      ? { ...inheritedOptions, ...selection?.options }
      : selection.options
  const selectedIdentity = catalog.resolve(model, selection ? options : undefined)
  const select = (model: UnifiedModel | null, options: ModelOptions) =>
    setOverride({ key, model, options })
  return {
    models: catalog.models,
    selectedModel: model,
    selectedIdentity,
    selectedModelOptions: options,
    loading,
    unavailable: !loading && !selectedIdentity,
    error: catalog.error,
    refreshModelCatalog: catalog.refresh,
    onModelSelectorOpenChange: open => {
      if (open)
        catalog.openPicker(selectedIdentity ? selectedIdentity.source === 'cloud' : undefined)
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

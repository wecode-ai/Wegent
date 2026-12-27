import { modelSelectionIdentityOptions } from '@wegent/collaboration/controls/runtimeModelSelection'
import { hasProviderKeyPrefix } from '@wegent/chat-core/runtime-model-selection'
import {
  findLocalModelConfigByModelName,
  LOCAL_MODEL_NAME_PREFIX,
} from '@/features/model-settings/localModelSettings'
import { getRuntimeProviderForModel, listRuntimeProviders } from '@/providers'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'

export function supportsSupervisorModelApi(format: unknown): boolean {
  return (
    format === 'openai-responses' ||
    format === 'openai-chat-completions' ||
    format === 'anthropic-messages'
  )
}

export function isNativeSupervisorSelection(selection: ModelSelectionConfig): boolean {
  const options = selection.options
  return (
    selection.modelType === 'runtime' &&
    (hasProviderKeyPrefix(selection.modelName) ||
      Boolean(
        options?.providerInstanceId || options?.nativeModelId || options?.runnerModelProvider
      ))
  )
}

export function supervisorModelNeedsCodex(selection?: ModelSelectionConfig | null): boolean {
  return Boolean(
    selection?.modelType === 'runtime' &&
    !selection.modelName.startsWith(LOCAL_MODEL_NAME_PREFIX) &&
    !isNativeSupervisorSelection(selection) &&
    !findLocalModelConfigByModelName(selection.modelName)
  )
}

export function isSelectableSupervisorModel(model: UnifiedModel): boolean {
  if (model.isActive === false || model.compatibilityDisabled) return false
  if (model.type !== 'runtime') {
    return Boolean(
      model.namespace?.trim() &&
      model.resourceUserId !== undefined &&
      Number.isSafeInteger(model.resourceUserId) &&
      model.resourceUserId >= 0
    )
  }
  return Boolean(getRuntimeProviderForModel(model)?.modelPolicy.supportsSupervisorModel(model))
}

export function modelSelectionKey(model: UnifiedModel | undefined): string {
  if (!model) return ''
  let runtimeProviderId: string | undefined
  for (const provider of listRuntimeProviders()) {
    runtimeProviderId = provider.modelPolicy.resolveModelProviderId?.(model)
    if (runtimeProviderId) break
  }
  if (model.type === 'runtime' && runtimeProviderId) {
    return JSON.stringify([model.type, model.name, runtimeProviderId])
  }
  return [
    model.type,
    model.name,
    model.namespace ?? '',
    model.resourceUserId === undefined ? '' : String(model.resourceUserId),
  ].join(':')
}

export function supervisorModelSelection(
  selectedModel: UnifiedModel,
  selectedModelOptions: ModelOptions
): ModelSelectionConfig {
  const { codexProviderName, codexProviderType } = selectedModel.config ?? {}
  return {
    modelName: selectedModel.name,
    modelType: selectedModel.type,
    options: {
      ...selectedModelOptions,
      ...modelSelectionIdentityOptions(selectedModel, selectedModelOptions),
      ...(typeof codexProviderName === 'string' ? { codexProviderName } : {}),
      ...(typeof codexProviderType === 'string' ? { codexProviderType } : {}),
    },
  }
}

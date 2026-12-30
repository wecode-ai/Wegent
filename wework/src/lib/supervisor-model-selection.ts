import { modelSelectionIdentityOptions } from '@wegent/collaboration/controls/runtimeModelSelection'
import { hasProviderKeyPrefix } from '@wegent/chat-core/runtime-model-selection'
import {
  findLocalModelConfigByModelName,
  LOCAL_MODEL_NAME_PREFIX,
} from '@/features/model-settings/localModelSettings'
import { modelSelectionKey } from '@/lib/model-ui'
import { getRuntimeProviderForModel, listRuntimeProviders } from '@/providers'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'

export function supportsSupervisorModelApi(format: unknown): boolean {
  return (
    format === 'openai-responses' ||
    format === 'openai-chat-completions' ||
    format === 'anthropic-messages'
  )
}

export function isClaudeCodeSupervisorSelection(selection?: ModelSelectionConfig | null): boolean {
  if (!selection || selection.modelType !== 'runtime') return false
  const options = selection.options
  const providerInstanceId = options?.providerInstanceId?.trim()
  if (
    selection.modelName.startsWith('acp:') ||
    (providerInstanceId && providerInstanceId !== 'claude_code') ||
    options?.runnerModelRuntime === 'acp'
  ) {
    return false
  }
  return (
    selection.modelName.startsWith('claude_code:') ||
    options?.runnerModelRuntime === 'claude_code' ||
    providerInstanceId === 'claude_code'
  )
}

export function isNativeSupervisorSelection(selection: ModelSelectionConfig): boolean {
  if (isClaudeCodeSupervisorSelection(selection)) return false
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
    !isClaudeCodeSupervisorSelection(selection) &&
    !isNativeSupervisorSelection(selection) &&
    !findLocalModelConfigByModelName(selection.modelName)
  )
}

export function supervisorModelSupportsDeepMode(model?: UnifiedModel | null): boolean {
  if (!model || model.type !== 'runtime') return false
  const provider = getRuntimeProviderForModel(model)
  if (!provider || provider.id === 'acp') return false
  if (provider.id === 'claude_code') {
    return provider.modelPolicy.supportsSupervisorModel(model)
  }
  if (provider.id === 'codex') {
    const kind = model.config?.weworkModelKind
    return kind === 'codex-official' || kind === 'codex-provider'
  }
  return false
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

export function supervisorModelKey(model: UnifiedModel | null): string {
  if (!model) return ''
  return model.type === 'runtime' ? modelSelectionKey(model) : scopedModelKey(model)
}

function scopedModelKey(model: UnifiedModel): string {
  return [model.type, model.name, model.namespace ?? '', model.resourceUserId ?? ''].join(':')
}

export function supervisorControlKeys(model: UnifiedModel): Set<string> {
  const keys = new Set([supervisorModelKey(model)])
  if (model.type !== 'runtime') return keys
  // Direct requests may also use a provider-only key. Accept that key only
  // when the catalog maps it to a single selectable model.
  for (const provider of listRuntimeProviders()) {
    const id = provider.modelPolicy.resolveModelProviderId?.(model)
    if (id) return keys.add(JSON.stringify([model.type, model.name, id]))
  }
  return keys.add(scopedModelKey(model))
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

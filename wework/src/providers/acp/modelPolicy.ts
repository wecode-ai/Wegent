import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import {
  hasProviderKeyPrefix,
  providerExecutionToolId,
} from '@wegent/chat-core/runtime-model-selection'
import { modelInterfaceProviderId } from '../../../electron/src/host/model-interface-runtime'
import type {
  ModelSelectionConfig,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/api'
import type {
  ConversationToolInstance,
  RuntimeConversationReplacementContext,
  RuntimeModelConfigInput,
  RuntimeModelSwitchContext,
  RuntimeProviderModelPolicy,
  RuntimeTextGenerationDecision,
  RuntimeTextGenerationInput,
} from '../contracts'
import { resolveProtectedAcpTaskModelName, usesReadOnlyAcpModelBinding } from './rolePolicy'

function harnessInstanceId(model: UnifiedModel | null | undefined): string | null {
  const provider = model?.config?.providerInstanceId
  return typeof provider === 'string' && provider ? provider : null
}

function delegatedAntigravityModelName(input: RuntimeModelConfigInput): string | undefined {
  if (input.modelOptions?.providerInstanceId !== 'antigravity') return undefined
  return input.modelOptions.weworkAntigravityModel || undefined
}

export const acpModelPolicy: RuntimeProviderModelPolicy = {
  waitsForCloudCatalogDefault: false,
  usesLegacyActiveProviderLookup: false,

  matchesModel(model: UnifiedModel): boolean {
    return model.runtime?.family === 'acp'
  },

  isManagedToolModel(model: UnifiedModel): boolean {
    return Boolean(model.config?.weworkAntigravityModel)
  },

  resolveFallbackSelectedModel(): null {
    return null
  },

  resolveExecutionTool(model: UnifiedModel): ConversationToolInstance | null {
    const label = model.config?.harnessProviderLabel
    const instance = model.config?.providerInstanceId ?? model.runtime?.provider
    if (typeof instance !== 'string' || !instance) return null
    return {
      id: providerExecutionToolId(instance),
      runtime: 'acp',
      label: typeof label === 'string' && label.trim() ? label : 'ACP',
    }
  },

  resolveToolIdForInstance(instance: ConversationToolInstance): string {
    return providerExecutionToolId(instance.id)
  },

  resolveToolIdForTask(
    address?: RuntimeTaskAddress | null,
    summary?: RuntimeTaskSummary | null
  ): string | undefined {
    const boundInstance =
      summary?.runtimeHandle?.providerInstanceId ?? address?.runtimeHandle?.providerInstanceId
    return typeof boundInstance === 'string' ? providerExecutionToolId(boundInstance) : undefined
  },

  matchesToolId(toolId: string | undefined): boolean {
    return hasProviderKeyPrefix(toolId)
  },

  formatToolLabel(toolId: string): string | undefined {
    return hasProviderKeyPrefix(toolId) ? 'ACP' : undefined
  },

  toolOptionTestId(toolId: string): string {
    return `workbench-conversation-tool-${toolId}`
  },

  requiresNewConversationForModelSwitch(context: RuntimeModelSwitchContext): boolean | null {
    const activeHarness =
      harnessInstanceId(context.activeModel) ?? context.activeSelection?.options?.providerInstanceId
    const targetHarness = harnessInstanceId(context.targetModel)
    if (
      context.targetModel &&
      (activeHarness ||
        (targetHarness &&
          (context.activeModel || context.activeSelection || context.activeProviderId)))
    ) {
      if (activeHarness !== targetHarness) return true
      if (activeHarness === 'antigravity') {
        const activeManaged =
          context.activeModel?.config?.weworkAntigravityModel ??
          context.activeSelection?.options?.weworkAntigravityModel
        return (
          Boolean(activeManaged) !== Boolean(context.targetModel.config?.weworkAntigravityModel)
        )
      }
      return false
    }
    return null
  },

  requiresConversationReplacement(context: RuntimeConversationReplacementContext): boolean {
    return (
      context.selectedRuntime !== context.boundRuntime ||
      context.selectedModelOptions?.providerInstanceId !==
        context.activeModelSelection?.options?.providerInstanceId
    )
  },

  resolveDelegatedModelName(input: RuntimeModelConfigInput): string | undefined {
    return delegatedAntigravityModelName(input)
  },

  resolveModelConfig(input: RuntimeModelConfigInput): Record<string, unknown> | null {
    const nativeModelId = input.modelOptions?.nativeModelId ?? input.modelName
    const delegatedModel = delegatedAntigravityModelName(input)
    if (!delegatedModel) {
      return nativeModelId ? { model_id: nativeModelId } : {}
    }
    if (isCloudModelType(input.modelType)) {
      return null
    }
    const id = input.resolveLocalModelId?.(delegatedModel)
    if (!id) throw new Error('The selected Antigravity model is unavailable')
    return {
      wework_model_kind: 'model-interface',
      wework_local_model_id: delegatedModel,
      model_provider: modelInterfaceProviderId(id),
      wework_model_interface: 'openai-chat-completions',
    }
  },

  resolveAssignmentModelBinding(nativeModel) {
    const instanceId = nativeModel.provider_instance_id ?? nativeModel.provider
    return {
      ...(instanceId ? { providerInstanceId: instanceId } : {}),
      modelOptions: {
        runnerModelProvider: nativeModel.provider,
        ...(instanceId
          ? { providerInstanceId: instanceId, nativeModelId: nativeModel.model_id }
          : {}),
      },
    }
  },

  supportsLocalTextGeneration(): boolean {
    return false
  },

  supportsSupervisorModel(): boolean {
    return false
  },

  supportsTaskReplyPrediction(
    address: RuntimeTaskAddress,
    modelSelection?: ModelSelectionConfig | null
  ): boolean {
    const handle = address.runtimeHandle
    const providerInstanceId =
      (typeof handle?.providerInstanceId === 'string' && handle.providerInstanceId) ||
      modelSelection?.options?.providerInstanceId
    if (providerInstanceId !== 'antigravity' && providerInstanceId !== 'antigravity_app') {
      return false
    }
    if (
      handle?.providerRevision === 'antigravity-wework-v1' ||
      Boolean(modelSelection?.options?.weworkAntigravityModel)
    ) {
      return false
    }
    return true
  },

  resolveTextGenerationDecision(input: RuntimeTextGenerationInput): RuntimeTextGenerationDecision {
    return input.modelOptions.providerInstanceId ? 'unsupported' : 'pass'
  },

  resolveProtectedTaskModelName: resolveProtectedAcpTaskModelName,
  usesReadOnlyModelBinding: usesReadOnlyAcpModelBinding,
}

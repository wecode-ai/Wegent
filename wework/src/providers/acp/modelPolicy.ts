import {
  hasProviderKeyPrefix,
  providerExecutionToolId,
} from '@wegent/chat-core/runtime-model-selection'
import type { RuntimeTaskAddress, RuntimeTaskSummary, UnifiedModel } from '@/types/api'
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

export const acpModelPolicy: RuntimeProviderModelPolicy = {
  waitsForCloudCatalogDefault: false,
  usesLegacyActiveProviderLookup: false,

  matchesModel(model: UnifiedModel): boolean {
    return model.runtime?.family === 'acp'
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
      return activeHarness !== targetHarness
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

  resolveModelConfig(input: RuntimeModelConfigInput): Record<string, unknown> {
    const nativeModelId = input.modelOptions?.nativeModelId ?? input.modelName
    return nativeModelId ? { model_id: nativeModelId } : {}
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

  resolveTextGenerationDecision(input: RuntimeTextGenerationInput): RuntimeTextGenerationDecision {
    return input.modelOptions.providerInstanceId ? 'unsupported' : 'pass'
  },

  resolveProtectedTaskModelName: resolveProtectedAcpTaskModelName,
  usesReadOnlyModelBinding: usesReadOnlyAcpModelBinding,
}

export * from '@wegent/collaboration/controls/runtimeModelSelection'

import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import { inferRuntimeName } from '@wegent/collaboration/controls/runtimeModelSelection'
import { isModelPickerDefault } from '@/lib/model-ui'
import {
  findRuntimeProvider,
  getDefaultRuntimeProvider,
  getRuntimeProvider,
  getRuntimeProviderForModel,
  getRuntimeProviderForToolId,
  listRuntimeProviders,
  type ConversationExecutionTool,
  type ConversationToolInstance,
} from '@/providers'
import type { ModelSelectionConfig, UnifiedModel } from '@/types/api'

export type { ConversationExecutionTool, ConversationToolInstance }

export function supportsLocalTextGeneration(model: UnifiedModel): boolean {
  if (model.isActive === false || model.compatibilityDisabled) return false
  const provider = getRuntimeProviderForModel(model)
  if (provider?.capabilities.isInstanceBound) {
    return provider.modelPolicy.supportsLocalTextGeneration(model)
  }
  if (isCloudModelType(model.type)) return true
  return Boolean(provider?.modelPolicy.supportsLocalTextGeneration(model))
}

export function conversationExecutionToolLabel(
  selectedToolId: string | undefined,
  catalogTool: ConversationToolInstance | undefined,
  modelTool: ConversationToolInstance | null
): string | undefined {
  if (catalogTool) return catalogTool.label
  if (modelTool && modelTool.id === selectedToolId) return modelTool.label
  if (!selectedToolId) return undefined
  return getRuntimeProviderForToolId(selectedToolId)?.modelPolicy.formatToolLabel(selectedToolId)
}

export function conversationExecutionTool(
  model: UnifiedModel | null
): ConversationToolInstance | null {
  if (!model) return null
  const runtime = inferRuntimeName(model)
  return getRuntimeProvider(runtime).modelPolicy.resolveExecutionTool(model)
}

export function conversationExecutionTools(
  models: UnifiedModel[],
  instances: ConversationToolInstance[]
) {
  const tools = new Map<string, ConversationExecutionTool>()
  for (const instance of instances) {
    const id = getRuntimeProvider(instance.runtime).modelPolicy.resolveToolIdForInstance(instance)
    tools.set(id, { ...instance, id, models: [], preferredModel: null })
  }
  for (const model of models) {
    const instance = conversationExecutionTool(model)
    if (!instance) continue
    const isManagedToolModel = Boolean(
      getRuntimeProviderForModel(model)?.modelPolicy.isManagedToolModel?.(model)
    )
    let tool = tools.get(instance.id)
    if (!tool && isManagedToolModel) continue
    if (!tool) {
      tool = { ...instance, models: [], preferredModel: null }
      tools.set(instance.id, tool)
    }
    if (isManagedToolModel) {
      if (!tool.managed_model_available) continue
      tool.available = true
    }
    tool.models.push(model)
    if (
      tool.available !== false &&
      !model.compatibilityDisabled &&
      (!tool.preferredModel || isModelPickerDefault(model))
    ) {
      tool.preferredModel = model
    }
  }
  return tools
}

export function savedConversationProvider(
  activeSelection?: ModelSelectionConfig | null
): string | null {
  return getDefaultRuntimeProvider().modelPolicy.resolveSavedProvider?.(activeSelection) ?? null
}

function nonInstanceBoundProviderId(runtime: string | null | undefined) {
  const provider = findRuntimeProvider(runtime)
  return provider && !provider.capabilities.isInstanceBound ? provider.id : null
}

function modelNativeProviderId(model: UnifiedModel | null) {
  const provider = getRuntimeProviderForModel(model)
  return provider && !provider.capabilities.isInstanceBound ? provider.id : null
}

export function requiresNewConversationForModelSwitch(
  activeModel: UnifiedModel | null | undefined,
  targetModel: UnifiedModel | null,
  activeSelection?: ModelSelectionConfig | null,
  activeProviderId?: string | null,
  supportsModelProviderSwitch = false,
  activeRuntime?: string
): boolean {
  const context = {
    activeModel,
    targetModel,
    activeSelection,
    activeProviderId,
    supportsModelProviderSwitch,
    activeRuntime,
  }
  for (const provider of listRuntimeProviders()) {
    if (!provider.capabilities.isInstanceBound) continue
    const decision = provider.modelPolicy.requiresNewConversationForModelSwitch(context)
    if (decision !== null) return decision
  }
  // The task runtime is authoritative even when the saved model is absent from the catalog.
  const currentFamily = nonInstanceBoundProviderId(activeRuntime)
  const targetFamily = modelNativeProviderId(targetModel)
  if (currentFamily && targetFamily && currentFamily !== targetFamily) return true
  const owner = findRuntimeProvider(activeRuntime) ?? getDefaultRuntimeProvider()
  return owner.modelPolicy.requiresNewConversationForModelSwitch(context) ?? false
}

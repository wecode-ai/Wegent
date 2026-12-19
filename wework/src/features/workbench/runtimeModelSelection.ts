export * from '@wegent/collaboration/controls/runtimeModelSelection'

import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import { inferRuntimeName } from '@wegent/collaboration/controls/runtimeModelSelection'
import { isModelPickerDefault, modelSelectionKey } from '@/lib/model-ui'
import {
  OPENCODE_ACP_PROVIDER_ID,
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
  instances: ConversationToolInstance[],
  forNewChat = false
) {
  const tools = new Map<string, ConversationExecutionTool>()
  for (const instance of instances) {
    const id = getRuntimeProvider(instance.runtime).modelPolicy.resolveToolIdForInstance(instance)
    tools.set(id, {
      ...instance,
      id,
      providerAvailable: instance.available,
      models: [],
      preferredModel: null,
    })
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
    if (tool.available === false || model.compatibilityDisabled) continue
    if (forNewChat) {
      if (model.isActive === false) continue
      tool.selectableModels ??= new Map()
      tool.selectableModels.set(modelSelectionKey(model), model)
    }
    if (!tool.preferredModel || isModelPickerDefault(model)) {
      tool.preferredModel = model
    }
  }
  return tools
}

export function conversationToolSetup(tools: ReadonlyMap<string, ConversationExecutionTool>) {
  // Managed models can make Antigravity selectable without a signed-in account.
  const antigravity = tools.get(providerExecutionToolId('antigravity'))?.providerAvailable
  // A successful ACP inventory always includes Antigravity, but omits unconfigured OpenCode.
  const openCode = tools.get(providerExecutionToolId(OPENCODE_ACP_PROVIDER_ID))
  return {
    antigravity: antigravity === false,
    openCode: antigravity !== undefined && !openCode?.providerAvailable,
    claudeCode: tools.get('claude_code')?.providerAvailable === false,
  }
}

export function modelForNewChatToolSwitch(
  ownershipKey: string,
  current: UnifiedModel | null,
  target: ConversationExecutionTool
) {
  const storageKey = (id: string) => `wework.newChatModel.${ownershipKey}.${id}`
  const source = conversationExecutionTool(current)
  if (current && source && !current.compatibilityDisabled && current.isActive !== false) {
    try {
      globalThis.localStorage?.setItem(storageKey(source.id), modelSelectionKey(current))
    } catch {
      // A failed preference write must not block switching tools.
    }
  }
  try {
    const key = globalThis.localStorage?.getItem(storageKey(target.id))
    if (key) return target.selectableModels?.get(key) ?? target.preferredModel
  } catch {
    // Storage can be unavailable even when the catalog is ready.
  }
  return target.preferredModel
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

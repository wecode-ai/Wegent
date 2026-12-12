import {
  hasProviderKeyPrefix,
  providerExecutionToolId,
} from '@wegent/chat-core/runtime-model-selection'
export * from '@wegent/collaboration/controls/runtimeModelSelection'

import type { ModelSelectionConfig, UnifiedModel } from '@/types/api'
import { CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME } from '@/features/model-settings/codexOfficialModels'
import { inferRuntimeName } from '@wegent/collaboration/controls/runtimeModelSelection'
import { isModelPickerDefault } from '@/lib/model-ui'
import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'

export function supportsLocalTextGeneration(model: UnifiedModel): boolean {
  if (model.isActive === false || model.compatibilityDisabled || model.runtime?.family === 'acp')
    return false
  return (
    isCloudModelType(model.type) ||
    model.config?.weworkModelKind === 'model-interface' ||
    model.config?.weworkModelKind === 'codex-provider' ||
    model.config?.weworkModelKind === 'codex-official'
  )
}

export interface ConversationToolInstance {
  id: string
  label: string
  runtime: 'codex' | 'claude_code' | 'acp'
  available?: boolean
  managed_model_available?: boolean
}

export interface ConversationExecutionTool extends ConversationToolInstance {
  models: UnifiedModel[]
  preferredModel: UnifiedModel | null
}

const nativeExecutionToolLabels = {
  codex: 'Codex',
  claude_code: 'Claude Code',
}

export function conversationExecutionToolLabel(
  selectedToolId: string | undefined,
  catalogTool: ConversationToolInstance | undefined,
  modelTool: ConversationToolInstance | null
): string | undefined {
  if (catalogTool) return catalogTool.label
  if (modelTool && modelTool.id === selectedToolId) return modelTool.label
  if (selectedToolId === 'codex' || selectedToolId === 'claude_code') {
    return nativeExecutionToolLabels[selectedToolId]
  }
  return hasProviderKeyPrefix(selectedToolId) ? 'ACP' : undefined
}

export function conversationExecutionTool(
  model: UnifiedModel | null
): ConversationToolInstance | null {
  if (!model) return null
  const runtime = inferRuntimeName(model)
  if (runtime === 'acp') {
    const label = model.config?.harnessProviderLabel
    const instance = model.config?.providerInstanceId ?? model.runtime?.provider
    if (typeof instance !== 'string' || !instance) return null
    return {
      id: providerExecutionToolId(instance),
      runtime,
      label: typeof label === 'string' && label.trim() ? label : 'ACP',
    }
  }
  return { id: runtime, runtime, label: nativeExecutionToolLabels[runtime] }
}

export function conversationExecutionTools(
  models: UnifiedModel[],
  instances: ConversationToolInstance[]
) {
  const tools = new Map<string, ConversationExecutionTool>()
  for (const instance of instances) {
    const id = instance.runtime === 'acp' ? providerExecutionToolId(instance.id) : instance.runtime
    tools.set(id, { ...instance, id, models: [], preferredModel: null })
  }
  for (const model of models) {
    const instance = conversationExecutionTool(model)
    if (!instance) continue
    let tool = tools.get(instance.id)
    if (!tool && model.config?.weworkAntigravityModel) continue
    if (!tool) {
      tool = { ...instance, models: [], preferredModel: null }
      tools.set(instance.id, tool)
    }
    if (model.config?.weworkAntigravityModel) {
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

function codexConversationProvider(
  model: UnifiedModel | null | undefined
): 'openai' | 'router' | null {
  if (!model || model.name === CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME) return null
  const configuredKind =
    typeof model.config?.weworkModelKind === 'string'
      ? model.config.weworkModelKind
      : typeof (model.config?.ui as Record<string, unknown> | undefined)?.family === 'string'
        ? ((model.config?.ui as Record<string, unknown>).family as string)
        : ''
  if (configuredKind === 'codex-official') return 'openai'
  if (configuredKind === 'codex-provider' || configuredKind === 'model-interface') return 'router'
  return model.provider && model.provider !== 'local' ? 'router' : null
}

export function savedConversationProvider(
  activeSelection?: ModelSelectionConfig | null
): string | null {
  const savedProviderId =
    activeSelection?.options?.runnerModelProvider ?? activeSelection?.options?.codexProviderId
  return activeSelection?.modelType && activeSelection.modelType !== 'runtime'
    ? 'router'
    : savedProviderId || null
}

function harnessInstanceId(model: UnifiedModel | null | undefined): string | null {
  const provider = model?.config?.providerInstanceId
  return typeof provider === 'string' && provider ? provider : null
}

function nativeHarnessFamily(runtime: string | null | undefined): 'codex' | 'claude_code' | null {
  if (runtime === 'codex') return runtime
  if (runtime === 'claude_code' || runtime === 'claude') return 'claude_code'
  return null
}

function modelHarnessFamily(model: UnifiedModel | null): 'codex' | 'claude_code' | null {
  if (model?.name === CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME) return null
  const family = nativeHarnessFamily(model?.runtime?.family)
  const kind = model?.config?.weworkModelKind
  return (
    family ??
    (kind === 'codex-official' || kind === 'codex-provider' || kind === 'model-interface'
      ? 'codex'
      : null)
  )
}

export function requiresNewConversationForModelSwitch(
  activeModel: UnifiedModel | null | undefined,
  targetModel: UnifiedModel | null,
  activeSelection?: ModelSelectionConfig | null,
  activeProviderId?: string | null,
  supportsModelProviderSwitch = false,
  activeRuntime?: string
): boolean {
  const activeHarness =
    harnessInstanceId(activeModel) ?? activeSelection?.options?.providerInstanceId
  const targetHarness = harnessInstanceId(targetModel)
  if (
    targetModel &&
    (activeHarness || (targetHarness && (activeModel || activeSelection || activeProviderId)))
  ) {
    if (activeHarness !== targetHarness) return true
    if (activeHarness === 'antigravity') {
      const activeManaged =
        activeModel?.config?.weworkAntigravityModel ??
        activeSelection?.options?.weworkAntigravityModel
      return Boolean(activeManaged) !== Boolean(targetModel.config?.weworkAntigravityModel)
    }
    return false
  }
  // The task runtime is authoritative even when the saved model is absent from the catalog.
  const currentFamily = nativeHarnessFamily(activeRuntime)
  const targetFamily = modelHarnessFamily(targetModel)
  if (currentFamily && targetFamily && currentFamily !== targetFamily) return true
  // Upgraded runtimes bind every inference profile to one native provider identity.
  if (supportsModelProviderSwitch) return false
  // A session's provider identity outlives its selectable catalog entry.
  const providerId = activeProviderId ?? savedConversationProvider(activeSelection)
  const activeProvider = providerId
    ? providerId === 'openai'
      ? 'openai'
      : 'router'
    : codexConversationProvider(activeModel)
  const targetProvider = codexConversationProvider(targetModel)
  return Boolean(activeProvider && targetProvider && activeProvider !== targetProvider)
}

import { builtinCodexCatalogModel } from '@wegent/chat-core/codex-catalog'
import { CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME } from '@wegent/chat-core/codex-official-models'
import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'
import type {
  ConversationToolInstance,
  RuntimeConversationReplacementContext,
  RuntimeModelConfigInput,
  RuntimeModelSwitchContext,
  RuntimeProviderModelPolicy,
  RuntimeTextGenerationDecision,
  RuntimeTextGenerationInput,
} from '../contracts'

const STALE_CODEX_PROVIDER_MODEL_PREFIX = 'codex-provider:'

function supportsSupervisorApiFormat(format: unknown): boolean {
  return (
    format === 'openai-responses' ||
    format === 'openai-chat-completions' ||
    format === 'anthropic-messages'
  )
}

export function resolveCodexConversationProvider(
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

export function resolveSavedCodexProvider(
  activeSelection?: ModelSelectionConfig | null
): string | null {
  const savedProviderId =
    activeSelection?.options?.runnerModelProvider ?? activeSelection?.options?.codexProviderId
  return activeSelection?.modelType && activeSelection.modelType !== 'runtime'
    ? 'router'
    : savedProviderId || null
}

export const codexModelPolicy: RuntimeProviderModelPolicy = {
  supportsPermissionMode: () => true,
  waitsForCloudCatalogDefault: true,
  usesLegacyActiveProviderLookup: true,

  matchesModel(model: UnifiedModel): boolean {
    if (model.name === CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME) return false
    if (model.runtime?.family === 'codex') return true
    const kind = model.config?.weworkModelKind
    return kind === 'codex-official' || kind === 'codex-provider' || kind === 'model-interface'
  },

  isManagedRuntimeModel(model: UnifiedModel): boolean {
    if (model.type !== 'runtime') return false
    const config = model.config && typeof model.config === 'object' ? model.config : {}
    const ui =
      config.ui && typeof config.ui === 'object' ? (config.ui as Record<string, unknown>) : {}
    return (
      config.weworkModelKind === 'codex-official' ||
      config.weworkModelKind === 'codex-provider' ||
      ui.family === 'codex-official' ||
      ui.family === 'codex-provider' ||
      (typeof ui.family === 'string' && ui.family.startsWith('codex-provider:'))
    )
  },

  resolveFallbackSelectedModel(): null {
    return null
  },

  resolveExecutionTool(): ConversationToolInstance {
    return { id: 'codex', runtime: 'codex', label: 'Codex' }
  },

  resolveToolIdForInstance(): string {
    return 'codex'
  },

  resolveToolIdForTask(): string {
    return 'codex'
  },

  matchesToolId(toolId: string | undefined): boolean {
    return toolId === 'codex'
  },

  formatToolLabel(toolId: string): string | undefined {
    return toolId === 'codex' ? 'Codex' : undefined
  },

  toolOptionTestId(): string {
    return 'workbench-harness-option-codex'
  },

  resolveSavedProvider: resolveSavedCodexProvider,

  resolveOptionProviderId(options?: ModelOptions): string | undefined {
    return (
      options?.runnerModelProvider?.trim() ||
      options?.codexProviderId?.trim() ||
      options?.codex_model_provider?.trim() ||
      undefined
    )
  },

  resolveModelProviderId(model: UnifiedModel): string | undefined {
    const configuredProviderId =
      typeof model.config?.codexProviderId === 'string' ? model.config.codexProviderId.trim() : ''
    return configuredProviderId || model.runtime?.provider?.trim() || undefined
  },

  resolveTelemetryProvider(weworkModelKind: unknown): string | null {
    return weworkModelKind === 'codex-official' ? 'openai' : null
  },

  requiresNewConversationForModelSwitch(context: RuntimeModelSwitchContext): boolean | null {
    if (context.supportsModelProviderSwitch) return false
    const providerId =
      context.activeProviderId ?? resolveSavedCodexProvider(context.activeSelection)
    const activeProvider = providerId
      ? providerId === 'openai'
        ? 'openai'
        : 'router'
      : resolveCodexConversationProvider(context.activeModel)
    const targetProvider = resolveCodexConversationProvider(context.targetModel)
    return Boolean(activeProvider && targetProvider && activeProvider !== targetProvider)
  },

  requiresConversationReplacement(context: RuntimeConversationReplacementContext): boolean {
    return context.selectedRuntime !== context.boundRuntime
  },

  validateModelSelection(input: RuntimeModelConfigInput): void {
    if (
      !isCloudModelType(input.modelType) &&
      input.modelName?.startsWith(STALE_CODEX_PROVIDER_MODEL_PREFIX)
    ) {
      throw new Error('Codex config.toml provider is no longer configured')
    }
  },

  resolveModelConfig(): Record<string, unknown> | null {
    return null
  },

  resolveAssignmentModelBinding(nativeModel) {
    return {
      modelOptions: {
        runnerModelProvider: nativeModel.provider,
      },
    }
  },

  supportsLocalTextGeneration(model: UnifiedModel): boolean {
    if (model.isActive === false || model.compatibilityDisabled) return false
    return (
      isCloudModelType(model.type) ||
      model.config?.weworkModelKind === 'model-interface' ||
      model.config?.weworkModelKind === 'codex-provider' ||
      model.config?.weworkModelKind === 'codex-official'
    )
  },

  supportsSupervisorModel(model: UnifiedModel): boolean {
    const kind = model.config?.weworkModelKind
    return (
      kind === 'codex-official' ||
      kind === 'codex-provider' ||
      (kind === 'model-interface' && supportsSupervisorApiFormat(model.config?.upstreamApiFormat))
    )
  },

  resolveTextGenerationDecision(input: RuntimeTextGenerationInput): RuntimeTextGenerationDecision {
    if (
      input.providerModelSelected ||
      input.modelOptions.codexProviderId ||
      input.modelOptions.codex_model_provider ||
      builtinCodexCatalogModel(input.modelId)
    ) {
      return 'runtime_native'
    }
    return 'pass'
  },
}

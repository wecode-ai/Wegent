import type { UnifiedModel } from '@/types/api'
import type {
  ConversationToolInstance,
  RuntimeConversationReplacementContext,
  RuntimeModelConfigInput,
  RuntimeProviderModelPolicy,
  RuntimeTextGenerationDecision,
  RuntimeTextGenerationInput,
} from '../contracts'

export const claudeCodeModelPolicy: RuntimeProviderModelPolicy = {
  // Claude's native approval modes do not enforce filesystem sandboxes.
  supportsPermissionMode: (_, mode) => mode === 'full-access',
  waitsForCloudCatalogDefault: false,
  usesLegacyActiveProviderLookup: false,

  matchesModel(model: UnifiedModel): boolean {
    return model.runtime?.family === 'claude_code' || model.runtime?.family === 'claude'
  },

  resolveFallbackSelectedModel(activeModel) {
    return activeModel ?? null
  },

  resolveExecutionTool(): ConversationToolInstance {
    return { id: 'claude_code', runtime: 'claude_code', label: 'Claude Code' }
  },

  resolveToolIdForInstance(): string {
    return 'claude_code'
  },

  resolveToolIdForTask(): string {
    return 'claude_code'
  },

  matchesToolId(toolId: string | undefined): boolean {
    return toolId === 'claude_code'
  },

  formatToolLabel(toolId: string): string | undefined {
    return toolId === 'claude_code' ? 'Claude Code' : undefined
  },

  toolOptionTestId(): string {
    return 'workbench-harness-option-claude_code'
  },

  requiresNewConversationForModelSwitch(): boolean | null {
    return null
  },

  requiresConversationReplacement(context: RuntimeConversationReplacementContext): boolean {
    return context.selectedRuntime !== context.boundRuntime
  },

  resolveModelConfig(input: RuntimeModelConfigInput): Record<string, unknown> | null {
    return input.modelName ? null : {}
  },

  resolveAssignmentModelBinding(nativeModel) {
    return {
      modelOptions: {
        runnerModelProvider: nativeModel.provider,
      },
    }
  },

  supportsLocalTextGeneration(): boolean {
    return false
  },

  supportsSupervisorModel(model: UnifiedModel): boolean {
    if (!model.name?.trim()) return false
    const providerInstanceId = model.config?.providerInstanceId
    if (
      typeof providerInstanceId === 'string' &&
      providerInstanceId.trim() &&
      providerInstanceId.trim() !== 'claude_code'
    ) {
      return false
    }
    return true
  },

  resolveTextGenerationDecision(input: RuntimeTextGenerationInput): RuntimeTextGenerationDecision {
    return input.modelOptions.runnerModelRuntime === 'claude_code' ? 'unsupported' : 'pass'
  },

  decorateModelControl(model: UnifiedModel | null): UnifiedModel | null {
    return model
      ? { ...model, config: { ...model.config, harnessProviderLabel: 'Claude Code' } }
      : model
  },
}

import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'

export interface ConversationActiveModelState {
  selection: ModelSelectionConfig | null
  runtimeHandle?: Record<string, unknown> | null
  threadId?: string | null
}

export interface ConversationModelControls {
  models: UnifiedModel[]
  findModel?(selection?: ModelSelectionConfig | null): UnifiedModel | null
  confirmedActiveModel?: ConversationActiveModelState
  selectedModel: UnifiedModel | null
  selectedModelOptions: ModelOptions
  loading: boolean
  unavailable?: boolean
  unavailableReason?: 'conversation_runtime_unsupported'
  error?: string | null
  onModelSelectorOpenChange?(open: boolean): void
  setSelectedModel(model: UnifiedModel | null): void
  setSelectedModelAndOptions(model: UnifiedModel, options: ModelOptions): void
  setSelectedModelOption(optionId: string, value: string): void
}

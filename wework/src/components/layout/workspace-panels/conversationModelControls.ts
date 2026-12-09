import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'

export interface ConversationModelControls {
  models: UnifiedModel[]
  findModel?(selection?: ModelSelectionConfig | null): UnifiedModel | null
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

import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { findRuntimeProvider } from '@/providers'
import type { ModelOptions, RuntimeTaskAddress, UnifiedModel } from '@/types/api'
import type {
  BlankPaneModelSelectionControls,
  RuntimeTaskModelSelectionControls,
} from './workbenchContextTypes'

interface RuntimeTaskModelControlSource {
  resolveRuntimeTaskModelSelection: (
    address: RuntimeTaskAddress
  ) => RuntimeTaskModelSelectionControls
  setRuntimeTaskSelectedModel: (address: RuntimeTaskAddress, model: UnifiedModel | null) => void
  setRuntimeTaskSelectedModelAndOptions: (
    address: RuntimeTaskAddress,
    model: UnifiedModel | null,
    options: ModelOptions
  ) => void
  setRuntimeTaskSelectedModelOption: (
    address: RuntimeTaskAddress,
    optionId: string,
    value: string
  ) => void
}

interface BlankPaneModelControlSource {
  resolveBlankPaneModelSelection: (
    scopeKey: string,
    projectId?: number | null
  ) => BlankPaneModelSelectionControls
  setBlankPaneSelectedModel: (
    scopeKey: string,
    model: UnifiedModel | null,
    projectId?: number | null
  ) => void
  setBlankPaneSelectedModelAndOptions: (
    scopeKey: string,
    model: UnifiedModel,
    options: ModelOptions,
    projectId?: number | null
  ) => void
  setBlankPaneSelectedModelOption: (
    scopeKey: string,
    optionId: string,
    value: string,
    projectId?: number | null
  ) => void
}

export type RuntimeTaskModelControlOverrides = Pick<
  ProjectChatControls,
  | 'fixedModelName'
  | 'activeModel'
  | 'selectedModel'
  | 'selectedModelOptions'
  | 'supportsModelProviderSwitch'
  | 'isModelSelectionReady'
  | 'setSelectedModel'
  | 'setSelectedModelAndOptions'
  | 'setSelectedModelOption'
  | 'getSelectedModel'
  | 'getSelectedModelOptions'
>

/**
 * Bind a conversation surface's model controls to the address it renders.
 *
 * Split panes share one workbench provider. Reading the provider's active
 * scope would make an inactive pane show, and send with, another
 * conversation's model.
 */
export function runtimeTaskModelControlOverrides(
  source: RuntimeTaskModelControlSource,
  address: RuntimeTaskAddress,
  selection: RuntimeTaskModelSelectionControls,
  runtime = address.runtime
): RuntimeTaskModelControlOverrides {
  const provider = findRuntimeProvider(runtime)
  const labelModel = (model: UnifiedModel | null) =>
    provider?.modelPolicy.decorateModelControl?.(model) ?? model
  return {
    fixedModelName: selection.fixedModelName,
    activeModel: labelModel(selection.activeModel),
    selectedModel: labelModel(selection.selectedModel),
    selectedModelOptions: selection.selectedModelOptions,
    supportsModelProviderSwitch: selection.supportsModelProviderSwitch,
    isModelSelectionReady: selection.selectionReady,
    setSelectedModel: model => source.setRuntimeTaskSelectedModel(address, model),
    setSelectedModelAndOptions: (model, options) =>
      source.setRuntimeTaskSelectedModelAndOptions(address, model, options),
    setSelectedModelOption: (optionId, value) =>
      source.setRuntimeTaskSelectedModelOption(address, optionId, value),
    getSelectedModel: () => source.resolveRuntimeTaskModelSelection(address).selectedModel,
    getSelectedModelOptions: () =>
      source.resolveRuntimeTaskModelSelection(address).selectedModelOptions,
  }
}

/**
 * Bind a blank new-conversation pane's model controls to its own pane scope so
 * editing model or options in a split blank pane never mutates an active task.
 */
export function blankPaneModelControlOverrides(
  source: BlankPaneModelControlSource,
  scopeKey: string,
  projectId: number | null,
  selection: BlankPaneModelSelectionControls
): RuntimeTaskModelControlOverrides {
  return {
    activeModel: null,
    selectedModel: selection.selectedModel,
    selectedModelOptions: selection.selectedModelOptions,
    supportsModelProviderSwitch: false,
    isModelSelectionReady: selection.selectionReady,
    setSelectedModel: model => source.setBlankPaneSelectedModel(scopeKey, model, projectId),
    setSelectedModelAndOptions: (model, options) =>
      source.setBlankPaneSelectedModelAndOptions(scopeKey, model, options, projectId),
    setSelectedModelOption: (optionId, value) =>
      source.setBlankPaneSelectedModelOption(scopeKey, optionId, value, projectId),
    getSelectedModel: () =>
      source.resolveBlankPaneModelSelection(scopeKey, projectId).selectedModel,
    getSelectedModelOptions: () =>
      source.resolveBlankPaneModelSelection(scopeKey, projectId).selectedModelOptions,
  }
}

import { useMemo } from 'react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import type { ModelSelectorProps } from './model-selector-types'
import {
  desktopFastModeState,
  modelSource,
  isVisibleModelSelectorControl,
} from './model-selector-utils'
import {
  getControlsForModel,
  getSelectedReasoningOption,
  type ModelControlConfig,
} from './model-ui'
import { persistentModeControl } from './PersistentModeButton'

function sourceLabel(model: UnifiedModel | null, t: CollaborationTranslate) {
  if (!model) return
  const source = modelSource(model)
  if (source === 'account')
    return t('workbench.model_source_local_chatgpt', '本机 ChatGPT 账户')
  if (source === 'cloud') return t('workbench.model_source_cloud', '云端模型')
  if (source === 'executor') {
    const label = model.config?.harnessProviderLabel
    return (
      (typeof label === 'string' && label.trim()) ||
      t('workbench.model_source_native_harnesses', '执行器提供的模型')
    )
  }
  return t('workbench.model_source_custom', '自定义模型')
}

export function useModelSelectorControls(
  model: ModelSelectorProps['selectedModel'],
  options: ModelSelectorProps['selectedModelOptions'],
  familyControls: ModelControlConfig[] | undefined,
  selectOption: ModelSelectorProps['onSelectModelOption'],
  selectWithOptions: ModelSelectorProps['onSelectModelAndOptions'],
  persistentModeEnabled: boolean,
  t: CollaborationTranslate
) {
  const hasOptions = Boolean(selectOption)
  const { controlsAboveFamilies, controlsBelowModels } = useMemo(() => {
    const controls = hasOptions
      ? model
        ? getControlsForModel(model)
        : (familyControls ?? [])
      : []
    const visible = controls.filter(isVisibleModelSelectorControl)
    return {
      controlsAboveFamilies: visible.filter(control => (control.scope ?? 'family') === 'family'),
      controlsBelowModels: visible.filter(
        control => model && control.scope === 'model' && control.placement === 'belowModels'
      ),
    }
  }, [familyControls, model, hasOptions])
  const reasoningControl = controlsAboveFamilies.find(control => control.id === 'reasoning')
  const speedControl = controlsBelowModels.find(control => control.id === 'speed')
  const reasoning = getSelectedReasoningOption(model, options)
  const selectedReasoningLabel = reasoning?.labelKey
    ? t(reasoning.labelKey, reasoning.label)
    : reasoning?.label
  return {
    controlsAboveFamilies,
    controlsBelowModels,
    reasoningControl,
    selectedModelSourceLabel: sourceLabel(model, t),
    selectedReasoningLabel,
    highlightedLabel:
      selectedReasoningLabel && (reasoning?.value === 'ultra' || reasoning?.value === 'persistent')
        ? { text: selectedReasoningLabel, persistent: reasoning.value === 'persistent' }
        : undefined,
    fastModeState: desktopFastModeState(speedControl, options),
    persistentMode: persistentModeEnabled
      ? persistentModeControl(model, options, reasoningControl, selectOption, selectWithOptions)
      : undefined,
  }
}

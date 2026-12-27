import { ListboxItem } from '@ui-sdk/react/listbox'
import { Check, Cloud } from 'lucide-react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import type { ModelSelectorProps } from './model-selector-types'
import {
  isCloudModel,
  modelProviderId,
  modelCompatibilityDisabledMessage,
  type ModelPowerPreset,
} from './model-selector-utils'
import { getControlsForModel, getModelDisplayLabel, isSameModelSelection } from './model-ui'
import { controlOption } from './recipes'
import { Radio } from './RadioGroup'
import styles from './ModelSelector.module.css'

export function DesktopModelOption({
  model,
  choiceKey,
  buttonTestId,
  selected,
  field,
  getModelOptionId,
  translate: t,
  selectedModelOptions,
  showVariants,
  onBlockedModelSelect,
  selectDesktopModel,
}: Pick<
  ModelSelectorProps,
  'field' | 'getModelOptionId' | 'selectedModelOptions' | 'onBlockedModelSelect'
> & {
  model: UnifiedModel
  choiceKey: string
  buttonTestId?: string
  selected: boolean
  translate: CollaborationTranslate
  showVariants: boolean
  selectDesktopModel(model: UnifiedModel): void
}) {
  const resolveControlLabel = (key: string, fallback: string) => t(key, fallback)
  const modelDisabled = Boolean(model.compatibilityDisabled)
  const reasoningVariantCount =
    showVariants && model.config?.providerModelByReasoning
      ? (getControlsForModel(model).find(control => control.id === 'reasoning')?.options.length ??
        0)
      : 0
  const disabledMessage = modelDisabled
    ? modelCompatibilityDisabledMessage(model.compatibilityDisabledReason, resolveControlLabel)
    : undefined
  const Option = field ? ListboxItem<string> : Radio
  return (
    <Option
      {...(field ? { render: <button type="button" />, disabled: modelDisabled } : {})}
      value={'model:' + choiceKey}
      aria-disabled={modelDisabled || undefined}
      type="button"
      data-value={field?.getValue(model)}
      data-testid={
        field?.optionTestId?.(model) ??
        (field && buttonTestId ? buttonTestId + '-option-' + field.getValue(model) : undefined) ??
        `model-option-${getModelOptionId?.(model) ?? model.name}`
      }
      data-model-provider-id={modelProviderId(model)}
      title={disabledMessage}
      onClick={() => {
        // Reapplying the current model can recover a session after its provider changed.
        if (selected && modelDisabled) onBlockedModelSelect?.(model, disabledMessage)
        else if (selected) selectDesktopModel(model)
      }}
      className={[
        controlOption,
        'shrink-0',
        modelDisabled
          ? 'cursor-not-allowed text-text-muted hover:bg-transparent focus-visible:bg-transparent'
          : 'text-text-primary hover:bg-muted focus-visible:bg-muted',
      ].join(' ')}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate font-normal">
        {disabledMessage ? (
          <span className="min-w-0 flex-1 truncate">
            {getModelDisplayLabel(model, selectedModelOptions, resolveControlLabel)}
          </span>
        ) : isCloudModel(model) ? (
          <span className="min-w-0 flex-1 truncate">
            {getModelDisplayLabel(model, {}, resolveControlLabel)}
          </span>
        ) : (
          getModelDisplayLabel(model, {}, resolveControlLabel)
        )}
        {isCloudModel(model) && (
          <Cloud
            aria-label={t('workbench.environment_cloud', '云端')}
            className="h-3.5 w-3.5 shrink-0 text-text-muted"
          />
        )}
      </span>
      {reasoningVariantCount > 1 ? (
        <span className="shrink-0 text-xs text-text-secondary">
          {t(
            'workbench.model_reasoning_variant_count',
            reasoningVariantCount + ' reasoning levels',
            { count: reasoningVariantCount }
          )}
        </span>
      ) : null}
      {selected && <Check className="h-4 w-4 shrink-0 text-text-secondary" />}
    </Option>
  )
}

export function ModelPresetOptions({
  models: groupModels,
  presets: powerPresets,
  defaultKey,
  selectedKey,
  translate: t,
  onSelect: selectPowerPreset,
}: {
  models: UnifiedModel[]
  presets: ModelPowerPreset[]
  defaultKey?: string
  selectedKey?: string
  translate: CollaborationTranslate
  onSelect(preset: ModelPowerPreset): void
}) {
  return powerPresets
    .filter(preset => groupModels.some(model => isSameModelSelection(model, preset.owner)))
    .map(preset => {
      const isDefaultPreset = preset.key === defaultKey
      const selected = selectedKey === preset.key
      return (
        <Radio
          value={'preset:' + preset.key}
          key={preset.key}
          type="button"
          data-testid={
            isDefaultPreset ? 'model-option-default' : `model-option-preset-${preset.name}`
          }
          data-model-preset={preset.name}
          onClick={() => {
            // Reapplying a preset is a business action even when its radio value is unchanged.
            if (selected) selectPowerPreset(preset)
          }}
          className={`${controlOption} shrink-0 transition-colors focus-visible:bg-muted`}
        >
          <span className="min-w-0 flex-1">
            <span className={styles.defaultTitle}>
              {isDefaultPreset ? t('workbench.default_model', '默认') : preset.label}
            </span>
            <span className={styles.defaultDescription}>
              {preset.description ??
                (isDefaultPreset
                  ? t('workbench.model_recommended_set', '推荐模型集')
                  : t('workbench.model_set', '模型集'))}
            </span>
          </span>
          {selected && <Check className="h-4 w-4 shrink-0 text-text-secondary" />}
        </Radio>
      )
    })
}

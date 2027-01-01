import { ListboxItem } from '@ui-sdk/react/listbox'
import { Check, Cloud } from 'lucide-react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import type { ModelSelectorProps } from './model-selector-types'
import {
  isCloudModel,
  reasoningLevelCount,
  modelProviderId,
  modelCompatibilityDisabledMessage,
  type ModelPowerPreset,
} from './model-selector-utils'
import { getModelDisplayLabel, isSameModelSelection } from './model-ui'
import { controlOption } from './recipes'
import { Radio } from './RadioGroup'
import styles from './ModelSelector.module.css'

export function DesktopModelOption({
  model,
  choiceKey,
  selected,
  field,
  getModelOptionId,
  translate: t,
  selectedModelOptions,
  showVariants,
  showCloudLabel,
  onBlockedModelSelect,
  selectDesktopModel,
}: Pick<
  ModelSelectorProps,
  'field' | 'getModelOptionId' | 'selectedModelOptions' | 'onBlockedModelSelect'
> & {
  model: UnifiedModel
  choiceKey: string
  selected: boolean
  translate: CollaborationTranslate
  showVariants: boolean
  showCloudLabel: boolean
  selectDesktopModel(model: UnifiedModel): void
}) {
  const resolveControlLabel = (key: string, fallback: string) => t(key, fallback)
  const modelDisabled = Boolean(model.compatibilityDisabled)
  const reasoningVariantCount = showVariants && !modelDisabled ? reasoningLevelCount(model) : 0
  const disabledMessage = modelDisabled
    ? modelCompatibilityDisabledMessage(model.compatibilityDisabledReason, resolveControlLabel)
    : undefined
  const fieldLabel = field?.getLabel?.(model)
  const Option = field ? ListboxItem<string> : Radio
  return (
    <Option
      disabled={field ? modelDisabled : undefined}
      value={'model:' + choiceKey}
      aria-disabled={modelDisabled || undefined}
      type={field ? undefined : 'button'}
      data-value={field?.getValue(model)}
      data-testid={
        field?.optionTestId?.(model) ?? `model-option-${getModelOptionId?.(model) ?? model.name}`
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
      <ModelOptionContent
        model={model}
        translate={t}
        selected={selected}
        label={fieldLabel}
        cloud={field?.isCloud?.(model) ?? isCloudModel(model)}
        showCloudLabel={showCloudLabel}
        reasoningVariantCount={reasoningVariantCount}
        options={disabledMessage ? selectedModelOptions : undefined}
      />
    </Option>
  )
}

export function ModelOptionContent({
  model,
  translate: t,
  selected,
  label: fieldLabel,
  cloud = isCloudModel(model),
  showCloudLabel = true,
  reasoningVariantCount = 0,
  options = {},
}: {
  model: UnifiedModel
  translate: CollaborationTranslate
  selected: boolean
  label?: string
  cloud?: boolean
  showCloudLabel?: boolean
  reasoningVariantCount?: number
  options?: ModelSelectorProps['selectedModelOptions']
}) {
  return (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate font-normal">
        <span className="min-w-0 truncate">
          {fieldLabel ?? getModelDisplayLabel(model, options, (key, fallback) => t(key, fallback))}
        </span>
        {cloud && showCloudLabel ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs font-medium text-text-primary">
            <Cloud aria-hidden className="size-3.5" />
            {t('workbench.environment_cloud', '云端')}
          </span>
        ) : (
          cloud && (
            <Cloud
              aria-hidden={fieldLabel ? true : undefined}
              aria-label={t('workbench.environment_cloud', '云端')}
              className="h-3.5 w-3.5 shrink-0 text-text-muted"
            />
          )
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
    </>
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

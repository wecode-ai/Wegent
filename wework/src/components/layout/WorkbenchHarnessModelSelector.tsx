import { modelFieldCatalog } from '@wegent/collaboration/controls/model-selector-utils'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { useTranslation } from '@/hooks/useTranslation'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import type { LocalHarnessId } from '@/lib/local-harness'

type Option = LocalHarnessModelOption
function indexOptions(options: Option[]) {
  return modelFieldCatalog(
    options,
    option => option.model,
    option => option.key
  )
}

// Installed apps share a single catalog snapshot.
const catalogs = new WeakMap<Option[], ReturnType<typeof indexOptions>>()

export function HarnessModelField({
  options,
  value,
  onChange,
  disabled = false,
  testId,
  label,
  defaultLabel,
  optionPrefix,
  className,
}: {
  options: Option[]
  value: string
  onChange: (option: Option | null) => void
  disabled?: boolean
  testId: string
  label: string
  defaultLabel?: string
  optionPrefix?: string
  className?: string
}) {
  const { t } = useTranslation('common')
  let catalog = catalogs.get(options)
  if (!catalog) {
    catalog = indexOptions(options)
    catalogs.set(options, catalog)
  }
  const { models, byKey, byModel, getValue } = catalog
  return (
    <ModelSelector
      models={models}
      selectedModel={byKey.get(value) ?? null}
      selectedModelOptions={{}}
      disabled={disabled}
      buttonTestId={testId}
      buttonAriaLabel={label}
      buttonClassName={className}
      menuPlacement="below"
      field={{
        value,
        getValue,
        optionTestId: optionPrefix ? model => optionPrefix + byModel.get(model)!.index : undefined,
        defaultOption: defaultLabel
          ? { value: '', label: defaultLabel, testId: optionPrefix && optionPrefix + 'native' }
          : undefined,
        placeholder: value
          ? t('workbench.harness_apps_model_unavailable', '模型不可用')
          : t('workbench.harness_apps_model_choose', '请选择模型'),
      }}
      onSelectModel={model => onChange(model ? byModel.get(model)!.item : null)}
    />
  )
}

export function WorkbenchHarnessModelSelector({
  harnessId,
  models,
  selectedModel,
  onModelChange,
  testId = 'workbench-harness-model-selector',
  optionTestIdPrefix = 'workbench-harness-model-option',
}: {
  harnessId: LocalHarnessId
  models: Option[]
  selectedModel: Option | null
  onModelChange: (model: Option | null) => void
  testId?: string
  optionTestIdPrefix?: string
}) {
  const { t } = useTranslation('common')
  return (
    <HarnessModelField
      options={models}
      value={selectedModel?.key ?? ''}
      onChange={onModelChange}
      testId={testId}
      label={t('workbench.harness_model_selector', '选择编码工具模型')}
      defaultLabel={t('workbench.harness_model_unspecified', '不指定模型')}
      optionPrefix={optionTestIdPrefix + '-' + harnessId + '-'}
      className="max-w-56"
    />
  )
}

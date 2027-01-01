import { harnessOptionCatalog } from '@/features/local-harness/localHarnessModels'
import type { ModelSelectorProps } from '@wegent/collaboration/controls/model-selector-types'
import type { LocalHarnessModelOption as Option } from '@/features/local-harness/localHarnessModels'

export function harnessModelFieldProps(
  options: Option[],
  value: string,
  onChange: (option: Option | null) => void,
  placeholder: string,
  defaultLabel?: string,
  optionPrefix?: string
): Pick<
  ModelSelectorProps,
  'models' | 'selectedModel' | 'selectedModelOptions' | 'field' | 'onSelectModel'
> {
  const { models, byKey, byModel, getValue } = harnessOptionCatalog(options)
  return {
    models,
    selectedModel: byKey.get(value) ?? null,
    selectedModelOptions: {},
    field: {
      value,
      getValue,
      resolveValue: key => byKey.get(key),
      optionTestId: optionPrefix ? model => optionPrefix + byModel.get(model)!.index : undefined,
      defaultOption: defaultLabel
        ? { value: '', label: defaultLabel, testId: optionPrefix && optionPrefix + 'native' }
        : undefined,
      placeholder,
    },
    onSelectModel: model => onChange(model ? byModel.get(model)!.item : null),
  }
}

import { memo, useMemo } from 'react'
import { createCollaborationTranslator } from '../i18n'
import { useMediaQuery } from '../media-query'
import { ModelSelector } from './ModelSelector'
import { modelFieldCatalog } from './model-selector-utils'

// Device catalogs expose opaque references and labels, without model execution settings.
interface ModelReferenceFieldProps {
  options: readonly {
    id: string
    label: string
    testId?: string
    source?: 'cloud' | 'native' | null
  }[]
  value: string
  onChange(value: string): void
  locale: string
  accessibleLabel: string
  testId: string
  className?: string
  disabled?: boolean
  placeholder?: string
  defaultOption?: { value: string; label: string }
}

export const ModelReferenceField = memo(function ModelReferenceField({
  options,
  value,
  onChange,
  locale,
  accessibleLabel,
  testId,
  className,
  disabled = false,
  placeholder,
  defaultOption,
}: ModelReferenceFieldProps) {
  const t = createCollaborationTranslator(locale.startsWith('zh') ? 'zh-CN' : 'en')
  const catalog = useMemo(
    () =>
      modelFieldCatalog(
        options,
        (item) => ({ name: item.id, displayName: item.label, type: 'runtime' }),
        (item) => item.id,
      ),
    [options],
  )
  return (
    <ModelSelector
      translate={t}
      isMobile={useMediaQuery('(max-width: 767px)')}
      emptyState={<p>{t('workbench.no_models', 'No models available')}</p>}
      models={catalog.models}
      selectedModel={catalog.byKey.get(value) ?? null}
      selectedModelOptions={{}}
      buttonTestId={testId}
      buttonAriaLabel={accessibleLabel}
      buttonClassName={className}
      disabled={disabled}
      field={{
        value,
        placeholder,
        defaultOption,
        grouped: false,
        getValue: catalog.getValue,
        getLabel: (model) => catalog.byModel.get(model)!.item.label,
        isCloud: (model) => catalog.byModel.get(model)!.item.source === 'cloud',
        optionTestId: (model) => catalog.byModel.get(model)!.item.testId,
      }}
      onSelectModel={(model) => {
        if (model) onChange(catalog.getValue(model))
        else if (defaultOption) onChange(defaultOption.value)
      }}
    />
  )
})

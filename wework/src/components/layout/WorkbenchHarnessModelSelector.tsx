import { Cpu } from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import type { LocalHarnessId } from '@/lib/local-harness'
import { Tooltip } from '@/components/ui/tooltip'

interface WorkbenchHarnessModelSelectorProps {
  harnessId: LocalHarnessId
  models: LocalHarnessModelOption[]
  selectedModel: LocalHarnessModelOption | null
  onModelChange: (model: LocalHarnessModelOption | null) => void
  testId?: string
  optionTestIdPrefix?: string
}

export function WorkbenchHarnessModelSelector({
  harnessId,
  models,
  selectedModel,
  onModelChange,
  testId = 'workbench-harness-model-selector',
  optionTestIdPrefix = 'workbench-harness-model-option',
}: WorkbenchHarnessModelSelectorProps) {
  const { t } = useTranslation('common')
  const defaultLabel = t('workbench.harness_model_unspecified', '不指定模型')
  const optionLabel = (model: LocalHarnessModelOption) =>
    `${model.label} · ${t(`workbench.harness_model_source_${model.source}`)}`

  return (
    <ActionMenu
      ariaLabel={t('workbench.harness_model_selector', '选择编码工具模型')}
      testId={testId}
      icon={Cpu}
      triggerLabel={
        <Tooltip
          label={(selectedModel ? optionLabel(selectedModel) : defaultLabel) ?? ''}
          onlyWhenTruncated="not-full"
        >
          <span className="max-w-48 truncate">
            {selectedModel ? optionLabel(selectedModel) : defaultLabel}
          </span>
        </Tooltip>
      }
      placement="bottom-end"
      density="compact"
      triggerClassName="flex max-w-56 items-center gap-1.5 rounded-lg px-2 text-sm text-text-secondary opacity-90 hover:bg-muted hover:text-text-primary hover:opacity-100 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30"
      items={[
        {
          label: defaultLabel,
          testId: `${optionTestIdPrefix}-${harnessId}-native`,
          onSelect: () => onModelChange(null),
        },
        ...models.map((model, index) => ({
          label: optionLabel(model),
          testId: `${optionTestIdPrefix}-${harnessId}-${index}`,
          onSelect: () => onModelChange(model),
        })),
      ]}
    />
  )
}

import { memo, useState } from 'react'
import { getModelUiMetadata } from '@/lib/model-ui'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check, ChevronDown, Cpu } from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import type { LocalHarnessModelOption } from '@/features/local-harness/localHarnessModels'
import type { LocalHarnessId } from '@/lib/local-harness'
import { Tooltip } from '@/components/ui/tooltip'

export interface WorkbenchHarnessModelSelectorProps {
  compact?: boolean
  harnessId: LocalHarnessId
  models: LocalHarnessModelOption[]
  selectedModel: LocalHarnessModelOption | null
  onModelChange: (model: LocalHarnessModelOption | null) => void
  selectionUnavailable?: boolean
  testId?: string
  optionTestIdPrefix?: string
}

function useHarnessModels({
  harnessId,
  models,
  selectedModel,
  onModelChange,
  selectionUnavailable,
  optionTestIdPrefix = 'workbench-harness-model-option',
}: WorkbenchHarnessModelSelectorProps) {
  const { t } = useTranslation('common')
  const defaultLabel = t('workbench.harness_model_unspecified', '不指定模型')
  const triggerLabel = selectionUnavailable ? t('workbench.harness_model_required') : defaultLabel
  const optionLabel = (model: LocalHarnessModelOption) =>
    `${model.label} · ${t(`workbench.harness_model_source_${model.source}`)}`

  const currentLabel = selectedModel ? optionLabel(selectedModel) : triggerLabel
  const optionAt = (row: number) => {
    const model = row === 0 ? null : models[row - 1]
    return {
      label: model ? optionLabel(model) : defaultLabel,
      checked: model ? model.key === selectedModel?.key : !selectedModel && !selectionUnavailable,
      testId: `${optionTestIdPrefix}-${harnessId}-${model ? row - 1 : 'native'}`,
      onSelect: () => onModelChange(model),
    }
  }
  return { currentLabel, optionAt, count: models.length + 1 }
}

const ROW_HEIGHT = 40
const VISIBLE_ROWS = 8
const OVERSCAN = 3

export const HandoffModelOptions = memo(function HandoffModelOptions(
  props: WorkbenchHarnessModelSelectorProps & { close: () => void }
) {
  const { count, optionAt } = useHarnessModels(props)
  const [topRow, setTopRow] = useState(0)
  const first = Math.max(0, Math.min(topRow, count - VISIBLE_ROWS) - OVERSCAN)
  const length = Math.min(count - first, VISIBLE_ROWS + 2 * OVERSCAN)
  return (
    <div
      className="overflow-y-auto px-2"
      style={{ maxHeight: ROW_HEIGHT * VISIBLE_ROWS }}
      onScroll={event => setTopRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
    >
      <div style={{ height: count * ROW_HEIGHT, paddingTop: first * ROW_HEIGHT }}>
        {Array.from({ length }, (_, offset) => {
          const item = optionAt(first + offset)
          return (
            <Button
              key={item.testId}
              style={{ height: ROW_HEIGHT, minHeight: ROW_HEIGHT }}
              data-testid={item.testId}
              type="button"
              variant="unstyled"
              aria-pressed={item.checked}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-muted"
              onClick={() => {
                item.onSelect()
                props.close()
              }}
            >
              <span className="flex-1 truncate">{item.label}</span>
              {item.checked && <Check className="size-4 shrink-0" aria-hidden />}
            </Button>
          )
        })}
      </div>
    </div>
  )
})

export function WorkbenchHarnessModelSelector(props: WorkbenchHarnessModelSelectorProps) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const { compact, selectedModel, testId = 'workbench-harness-model-selector' } = props
  const { currentLabel, count, optionAt } = useHarnessModels(props)
  return (
    <ActionMenu
      ariaLabel={[t('workbench.harness_model_selector'), currentLabel].join(' · ')}
      testId={testId}
      icon={Cpu}
      triggerLabel={
        <>
          <Tooltip label={currentLabel} onlyWhenTruncated="not-full">
            <span className="min-w-0 max-w-48 truncate">
              {compact && selectedModel
                ? getModelUiMetadata(selectedModel.model).modelLabel
                : currentLabel}
            </span>
          </Tooltip>
          {compact && (
            <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
          )}
        </>
      }
      placement="bottom-end"
      density={compact ? 'dense' : 'compact'}
      triggerClassName={
        compact
          ? 'flex min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-full px-2 text-sm text-text-primary hover:bg-muted'
          : 'flex max-w-56 items-center gap-1.5 rounded-lg px-2 text-sm text-text-secondary opacity-90 hover:bg-muted hover:text-text-primary hover:opacity-100 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30'
      }
      onOpenChange={setOpen}
      items={open ? Array.from({ length: count }, (_, row) => optionAt(row)) : []}
    />
  )
}

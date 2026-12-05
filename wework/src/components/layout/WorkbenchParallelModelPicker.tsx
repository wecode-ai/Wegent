import { Columns2 } from 'lucide-react'
import {
  Checkbox,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '@wegent/collaboration/controls'
import { composerContextAction } from '@wegent/collaboration/controls/recipes'
import { useTranslation } from '@/hooks/useTranslation'
import { getModelUiMetadata, modelSelectionKey } from '@/lib/model-ui'
import type { UnifiedModel } from '@/types/api'

export function WorkbenchParallelModelPicker({
  models,
  primaryModel,
  selected,
  onToggle,
}: {
  models: readonly UnifiedModel[]
  primaryModel: UnifiedModel | null
  selected: ReadonlyMap<string, UnifiedModel>
  onToggle: (model: UnifiedModel, checked: boolean) => void
}) {
  const { t } = useTranslation('common')
  const title = t('workbench.parallel_models')
  const triggerLabel = selected.size
    ? t('workbench.parallel_model_count', { count: selected.size + 1 })
    : title
  const choices = new Map(models.map(model => [modelSelectionKey(model), model]))
  for (const [key, model] of selected) {
    if (!choices.has(key)) choices.set(key, model)
  }
  const available = new Set(models.map(modelSelectionKey))
  return (
    <Popover>
      <PopoverTrigger
        data-testid="workbench-parallel-models"
        aria-label={triggerLabel}
        title={title}
        className={composerContextAction}
      >
        <Columns2 size={16} aria-hidden="true" />
        {triggerLabel}
      </PopoverTrigger>
      <PopoverContent className="max-h-72 w-64 overflow-auto p-2" align="start">
        <PopoverTitle className="px-2 py-1 text-sm font-medium">{title}</PopoverTitle>
        <PopoverDescription className="px-2 pb-2 text-sm text-text-secondary">
          {t('workbench.parallel_models_description')}
        </PopoverDescription>
        {primaryModel && (
          <div className="truncate px-2 pb-1 text-sm text-text-secondary">
            {t('workbench.parallel_model_primary', {
              model: getModelUiMetadata(primaryModel).modelLabel,
            })}
          </div>
        )}
        {[...choices].map(([key, model]) => {
          const label = getModelUiMetadata(model).modelLabel
          return (
            <label
              key={key}
              className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-muted"
            >
              <Checkbox
                checked={selected.has(key)}
                data-testid={`workbench-parallel-model-${model.modelId || model.name}`}
                onCheckedChange={checked => onToggle(model, checked === true)}
              />
              <span className="truncate text-sm" title={label}>
                {available.has(key)
                  ? label
                  : t('workbench.parallel_model_unavailable', { model: label })}
              </span>
            </label>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}

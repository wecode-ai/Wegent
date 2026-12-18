import { Columns2, SlidersHorizontal } from 'lucide-react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { Button } from '../markdown/Button'
import { Checkbox } from './Checkbox'
import { controlOption } from './recipes'
import { Tooltip } from './Tooltip'

export function ParallelModelOption({
  model,
  testId,
  label,
  primary,
  selected,
  unavailable,
  limitReached,
  translate: t,
  onToggle,
}: {
  model: UnifiedModel
  testId: string
  label: string
  primary: boolean
  selected: boolean
  unavailable: boolean
  limitReached: boolean
  translate: CollaborationTranslate
  onToggle: (model: UnifiedModel, checked: boolean) => void
}) {
  return (
    <label
      className={cn(
        controlOption,
        'shrink-0',
        limitReached && !selected && !primary
          ? 'cursor-not-allowed text-text-muted'
          : 'text-text-primary hover:bg-muted'
      )}
    >
      <Checkbox
        checked={primary || selected}
        disabled={primary || (limitReached && !selected)}
        data-testid={testId}
        onCheckedChange={checked => onToggle(model, checked === true)}
      />
      <Tooltip label={label ?? ''} onlyWhenTruncated="not-full">
        <span className="min-w-0 flex-1 truncate">
          {unavailable
            ? t('workbench.parallel_model_unavailable', '{{model}} is no longer available', {
                model: label,
              })
            : label}
        </span>
      </Tooltip>
      {primary && (
        <span className="shrink-0 text-xs text-text-secondary">
          {t('workbench.parallel_model_primary_label', 'Primary model')}
        </span>
      )}
    </label>
  )
}

export function ParallelModelModeAction({
  active,
  translate: t,
  onToggle,
}: {
  active: boolean
  translate: CollaborationTranslate
  onToggle: () => void
}) {
  return (
    <div className="border-t border-border/50 p-1">
      <Button
        variant="unstyled"
        data-testid="model-selector-parallel-toggle"
        className={cn(
          controlOption,
          'w-full justify-start gap-2 px-2 text-text-secondary hover:bg-muted hover:text-text-primary'
        )}
        onClick={onToggle}
      >
        {active ? (
          <SlidersHorizontal size={16} aria-hidden="true" />
        ) : (
          <Columns2 size={16} aria-hidden="true" />
        )}
        {active
          ? t('workbench.parallel_models_primary_settings', 'Primary model settings')
          : t('workbench.parallel_models', 'Select multiple models')}
      </Button>
    </div>
  )
}

import type { StandInIdentity } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { StandInModelFields } from './StandInComposer'
import { useStandInModels } from './useStandInModels'

export function StandInBackgroundModel({
  kind,
  role,
  value,
  services,
  disabled,
  onChange,
}: {
  kind: 'review' | 'learning'
  role: Pick<StandInIdentity, 'enabled' | 'prompt'> & { executionDeviceId: string; version: number }
  value: StandInIdentity['reviewModel']
  services: WorkbenchServices
  disabled: boolean
  onChange(value: StandInIdentity['reviewModel']): void
}) {
  const { t } = useTranslation('common')
  const draft = { ...role, model: value?.model, modelOptions: value?.modelOptions }
  const models = useStandInModels(services, draft, 'codex')
  const prefix = `stand-in-${kind}-model`
  const labelId = `${prefix}-label`
  const label = t(`standIn.workspace.${kind}_model`)
  const description = t(`standIn.workspace.${kind}_model_help`)
  const fields = (
    <StandInModelFields
      draft={draft}
      disabled={disabled}
      models={kind === 'learning' && !value?.model ? { ...models, selectedModel: null } : models}
      buttonTestId={`${prefix}-select`}
      buttonClassName={
        kind === 'learning'
          ? `w-full justify-between gap-2 rounded-lg border border-border bg-background px-3 md:h-9 ${
              value?.model ? '' : 'text-text-secondary'
            }`.trim()
          : undefined
      }
      loadingTestId={`${prefix}-loading`}
      retryTestId={`${prefix}-retry`}
      menuAlign="start"
      onChange={update => {
        const next = typeof update === 'function' ? update(draft) : update
        onChange(
          next.model == null && (kind === 'learning' || next.model !== draft.model)
            ? undefined
            : { model: next.model, modelOptions: next.modelOptions }
        )
      }}
    />
  )

  if (kind === 'learning') {
    return (
      <div
        role="group"
        aria-labelledby={labelId}
        data-testid={prefix}
        className="space-y-2 px-3 py-3"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div id={labelId} className="text-sm font-medium text-text-primary">
              {label}
            </div>
            <p className="mt-0.5 text-xs leading-4 text-text-secondary">{description}</p>
          </div>
          {value?.model && (
            <ControlButton
              variant="ghost"
              size="sm"
              type="button"
              disabled={disabled}
              data-testid="stand-in-learning-model-reset"
              className="shrink-0 text-xs font-normal text-text-secondary hover:text-text-primary md:min-h-7 md:px-2"
              onClick={() => onChange(undefined)}
            >
              {t('standIn.workspace.learning_model_reset')}
            </ControlButton>
          )}
        </div>
        <div className="min-w-0">{fields}</div>
      </div>
    )
  }

  return (
    <fieldset
      className="grid grid-cols-[5rem_minmax(0,1fr)] items-start gap-x-3 text-sm"
      aria-labelledby={labelId}
      data-testid={prefix}
    >
      <span id={labelId} className="pt-1.5 text-text-secondary">
        {label}
      </span>
      <div className="min-w-0">
        {fields}
        <p className="text-xs text-text-secondary">{description}</p>
      </div>
    </fieldset>
  )
}

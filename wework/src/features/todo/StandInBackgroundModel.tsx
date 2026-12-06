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
  return (
    <fieldset
      className="grid grid-cols-[5rem_minmax(0,1fr)] items-start gap-x-3 text-sm"
      aria-labelledby={`${prefix}-label`}
      data-testid={prefix}
    >
      <span id={`${prefix}-label`} className="pt-1.5 text-text-secondary">
        {t(`standIn.workspace.${kind}_model`)}
      </span>
      <div className="min-w-0">
        <StandInModelFields
          draft={draft}
          disabled={disabled}
          models={
            kind === 'learning' && !value?.model ? { ...models, selectedModel: null } : models
          }
          buttonTestId={`${prefix}-select`}
          loadingTestId={`${prefix}-loading`}
          retryTestId={`${prefix}-retry`}
          onChange={update => {
            const next = typeof update === 'function' ? update(draft) : update
            onChange(
              next.model == null && (kind === 'learning' || next.model !== draft.model)
                ? undefined
                : { model: next.model, modelOptions: next.modelOptions }
            )
          }}
        />
        {kind === 'learning' && value && (
          <ControlButton
            type="button"
            disabled={disabled}
            data-testid="stand-in-learning-model-reset"
            onClick={() => onChange(undefined)}
          >
            {t('standIn.workspace.learning_model_reset')}
          </ControlButton>
        )}
        <p className="text-xs text-text-secondary">{t(`standIn.workspace.${kind}_model_help`)}</p>
      </div>
    </fieldset>
  )
}

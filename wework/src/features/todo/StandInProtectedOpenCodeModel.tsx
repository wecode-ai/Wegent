import type { ProtectedOpenCodeModel } from '@/api/personalStandIn'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { SettingsRow } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import type { UnifiedModel } from '@/types/api'
import { supportsCloudExecution } from '@wegent/chat-core/model-execution'
import { Button } from '@wegent/collaboration/markdown/Button'
import { modelSelectionKey } from '@wegent/collaboration/controls/model-ui'
import { useMemo } from 'react'
import { StandInSettingsError } from './StandInSettingsLayout'
import type { useStandInModels } from './useStandInModels'

function modelReference(model: UnifiedModel): ProtectedOpenCodeModel | undefined {
  if (
    model.type === 'runtime' ||
    !model.name.trim() ||
    !model.namespace?.trim() ||
    model.resourceUserId == null ||
    !Number.isSafeInteger(model.resourceUserId) ||
    model.resourceUserId < 0
  )
    return
  return {
    name: model.name,
    type: model.type,
    namespace: model.namespace,
    resource_user_id: model.resourceUserId,
  }
}

export function StandInProtectedOpenCodeModel({
  value,
  catalog,
  disabled,
  onChange,
}: {
  value?: ProtectedOpenCodeModel
  catalog: ReturnType<typeof useStandInModels>['cloudCatalog']
  disabled: boolean
  onChange(value?: ProtectedOpenCodeModel): void
}) {
  const { t } = useTranslation('common')
  const { models, byIdentity } = useMemo(() => {
    const models: UnifiedModel[] = []
    const byIdentity = new Map<string, UnifiedModel>()
    const labelCounts = new Map<string, number>()
    for (const model of catalog.models ?? []) {
      if (
        model.isActive === false ||
        model.compatibilityDisabled ||
        !supportsCloudExecution(model) ||
        !modelReference(model)
      )
        continue
      const { name, type, displayName, namespace, resourceUserId } = model
      const entry = { name, type, displayName, namespace, resourceUserId }
      const key = modelSelectionKey(entry)
      if (byIdentity.has(key)) continue
      models.push(entry)
      byIdentity.set(key, entry)
      const label = displayName || name
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
    }
    for (const model of models) {
      const label = model.displayName || model.name
      if ((labelCounts.get(label) ?? 0) > 1) model.displayName = `${label} · ${model.namespace}`
    }
    return { models, byIdentity }
  }, [catalog.models])
  const savedModel = value && {
    name: value.name,
    type: value.type,
    namespace: value.namespace,
    resourceUserId: value.resource_user_id,
  }
  const matchingModel = savedModel && byIdentity.get(modelSelectionKey(savedModel))
  const unavailable = value && catalog.models && !matchingModel
  return (
    <div role="group" aria-label={t('standIn.workspace.protected_opencode_model')}>
      <SettingsRow
        className="px-0 max-md:[&_button]:min-h-11"
        label={t('standIn.workspace.protected_opencode_model')}
        description={t('standIn.workspace.protected_opencode_model_help')}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <ModelSelector
            models={models}
            getModelOptionId={modelSelectionKey}
            selectedModel={matchingModel ?? savedModel ?? null}
            selectedModelOptions={{}}
            disabled={disabled}
            buttonTestId="stand-in-protected-opencode-model-select"
            buttonAriaLabel={t('standIn.workspace.protected_opencode_model')}
            emptyTriggerLabel={t('standIn.workspace.protected_opencode_model_choose')}
            emptyState={
              <p className="px-3 py-4 text-sm text-text-secondary">
                {catalog.loading
                  ? t('workbench.local_model_loading_models_action')
                  : catalog.error || t('standIn.workspace.protected_opencode_model_empty')}
              </p>
            }
            onSelectModel={model => {
              const reference = model && modelReference(model)
              if (!reference) return false
              onChange(reference)
            }}
          />
          {value && (
            <Button
              variant="ghost"
              disabled={disabled}
              data-testid="stand-in-protected-opencode-model-clear"
              onClick={() => onChange()}
            >
              {t('standIn.workspace.protected_opencode_model_clear')}
            </Button>
          )}
        </div>
      </SettingsRow>
      {catalog.loading && (
        <p role="status" className="text-xs text-text-secondary">
          {t('workbench.local_model_loading_models_action')}
        </p>
      )}
      <StandInSettingsError
        error={catalog.error || (unavailable ? t('standIn.errors.model_unavailable') : null)}
        retry={
          catalog.error
            ? {
                testId: 'stand-in-protected-opencode-model-retry',
                disabled,
                onClick: catalog.refresh,
              }
            : undefined
        }
      />
    </div>
  )
}

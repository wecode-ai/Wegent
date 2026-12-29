import { useRunnerUi } from './runnerUi'
import { modelFieldCatalog } from '../controls/model-selector-utils'
import { ModelSelector } from '../controls/ModelSelector'
import { useMediaQuery } from '../media-query'
import { runnerModelCatalog, runnerModelDisplayName } from './runnerModelCatalog'
import { useMemo } from 'react'
import { runnerModelIdentity, runnerModelKey, type RunnerEnvironment } from './runnerRouting'

import { Button as ControlButton } from '../markdown/Button'
import { AgentEnvironmentPicker } from './AgentEnvironmentPicker'
import type { useAgentRouting } from './useAgentRouting'

type Routing = ReturnType<typeof useAgentRouting>
const accountSources = (environment: RunnerEnvironment) =>
  [
    ...new Set(
      environment.models
        .map(model => (model.runtime === 'acp' ? undefined : model.account_label))
        .filter(Boolean)
    ),
  ].join(', ')

function CatalogFailure({
  message,
  retry,
  testId,
  disabled,
  blocking = true,
}: {
  message: string
  retry: () => Promise<void>
  testId: string
  disabled: boolean
  blocking?: boolean
}) {
  const { t } = useRunnerUi()
  return (
    <div
      className="flex flex-wrap items-center gap-x-2 text-xs"
      role={blocking ? 'alert' : 'status'}
    >
      <span className={blocking ? 'text-destructive' : 'text-text-secondary'}>{message}</span>
      <ControlButton
        type="button"
        variant="unstyled"
        data-testid={testId}
        disabled={disabled}
        className="text-text-primary underline underline-offset-4"
        onClick={() => void retry()}
      >
        {t('workbench.runner_catalog_retry')}
      </ControlButton>
    </div>
  )
}

export function AgentEnvironmentFields({
  routing,
  disabled,
  prefix,
  label,
  selectionOnly = false,
  fixedOnly = false,
}: {
  routing: Routing
  disabled: boolean
  prefix: string
  label?: string
  selectionOnly?: boolean
  fixedOnly?: boolean
}) {
  const { t } = useRunnerUi()
  const policy = routing.executionPolicy
  const environment = policy?.mode === 'fixed' ? routing.candidates[0] : undefined
  const accounts = useMemo(() => (environment ? accountSources(environment) : ''), [environment])
  return (
    <div className="min-w-0 space-y-1.5 text-sm text-text-secondary">
      <div className="space-y-1.5">
        <span>{label ?? t('workbench.runner_environment')}</span>
        <AgentEnvironmentPicker
          open={routing.environmentPickerOpen}
          onOpenChange={routing.setEnvironmentPickerOpen}
          testId={`${prefix}-environment`}
          disabled={disabled}
          loading={routing.environmentLoading}
          environments={routing.environments}
          selectionOnly={selectionOnly}
          fixedOnly={fixedOnly}
          projectScoped={routing.hasProject}
          value={
            policy?.mode === 'fixed' ? policy.environment_id : policy ? `policy:${policy.mode}` : ''
          }
          onChange={value =>
            routing.setExecutionPolicy(
              value === 'policy:project_pool'
                ? { mode: 'project_pool' }
                : value === 'policy:user_select'
                  ? { mode: 'user_select' }
                  : { mode: 'fixed', environment_id: value }
            )
          }
        />
      </div>
      {selectionOnly &&
        !routing.error &&
        !routing.environmentLoading &&
        !routing.environments.some(item => item.project_authorized) && (
          <p
            role="status"
            className="text-xs text-text-muted"
            data-testid={`${prefix}-environment-empty`}
          >
            {t('workbench.runner_environment_setup_hint')}
          </p>
        )}
      {environment ? (
        <p className="break-words">
          {t(`workbench.runner_owner_${environment.owner_type}`)} ·{' '}
          {t(`workbench.runner_status_${environment.status}`)}
          {routing.runtime !== 'acp' && ` · ${accounts || t('workbench.runner_account_unknown')}`}
        </p>
      ) : policy?.mode === 'fixed' &&
        policy.environment_id &&
        !routing.error &&
        !routing.environmentLoading ? (
        <p role="alert" className="text-xs text-destructive">
          {t('workbench.runner_environment_unavailable_hint')}
        </p>
      ) : null}
      {fixedOnly && !environment && !policy && (
        <p>{t('workbench.agent_creator_acp_requires_device')}</p>
      )}
      {policy?.mode === 'project_pool' && <p>{t('workbench.runner_project_pool_hint')}</p>}
      {policy?.mode === 'user_select' && <p>{t('workbench.runner_default_hint')}</p>}
      {routing.candidates
        .filter(environment => environment.catalog_error)
        .map(environment => (
          <p key={environment.id} role="alert" className="text-xs text-destructive">
            {environment.name} ·{' '}
            {environment
              .catalog_error!.split(',')
              .map(code =>
                t(`workbench.runner_catalog_${code.trim()}`, {
                  defaultValue: t('workbench.runner_catalog_error'),
                })
              )
              .join(' · ')}
          </p>
        ))}
      {routing.error && (
        <CatalogFailure
          message={routing.error}
          retry={routing.reloadEnvironments}
          disabled={disabled}
          testId={prefix + '-retry-environments'}
        />
      )}
    </div>
  )
}

export function AgentModelFields({
  routing,
  disabled,
  prefix,
  testId,
  canEditEnvironment = true,
  selectionOnly = false,
}: {
  routing: Routing
  disabled: boolean
  prefix: string
  testId?: string
  canEditEnvironment?: boolean
  selectionOnly?: boolean
}) {
  const { t } = useRunnerUi()
  const environmentSelected = Boolean(
    routing.executionPolicy &&
    (routing.executionPolicy.mode !== 'fixed' || routing.executionPolicy.environment_id)
  )

  const deviceModelsAvailable = routing.models.length > 0 && routing.cloudModels.length === 0
  const canSpecifyDevice =
    canEditEnvironment && !selectionOnly && routing.executionPolicy?.mode === 'project_pool'
  const chooseAtRuntime = !selectionOnly && routing.modelMode === 'user_select'
  const modelValue = chooseAtRuntime
    ? 'user_select'
    : routing.model
      ? runnerModelKey(routing.model)
      : ''
  const sources = useMemo(() => {
    if (chooseAtRuntime || !routing.model || routing.model.runtime === 'acp') return []
    return routing.candidates.flatMap(environment => {
      const model = environment.models.find(candidate => runnerModelKey(candidate) === modelValue)
      return model ? [{ environment, account: model.account_label }] : []
    })
  }, [chooseAtRuntime, modelValue, routing.model, routing.candidates])

  const isMobile = useMediaQuery('(max-width: 767px)')
  const { models, modelsByKey, cloudCatalogModels, runtime } = routing
  const catalog = useMemo(() => {
    const entries = runnerModelCatalog(
      models.filter(model => model.source !== 'cloud'),
      cloudCatalogModels,
      runtime
    )
    const byKey = new Map(entries.map(entry => [runnerModelKey(entry.identity), entry.model]))
    const ordered = []
    for (const key of modelsByKey.keys()) {
      const model = byKey.get(key)
      if (model) ordered.push({ key, model })
    }
    return modelFieldCatalog(ordered, entry => entry.model, entry => entry.key)
  }, [models, modelsByKey, cloudCatalogModels, runtime])
  const getLabel = useMemo(() => {
    type Model = (typeof catalog.models)[number]
    const labels = new WeakMap<Model, string>()
    return (model: Model) => {
      const cached = labels.get(model)
      if (cached !== undefined) return cached
      const runner = modelsByKey.get(catalog.getValue(model))!
      const provider =
        runner.runtime === 'acp' ? (runner.account_label || runner.provider) + ' · ' : ''
      const name = runnerModelDisplayName(runner, (key, fallback) =>
        t(key, { defaultValue: fallback })
      )
      const source = t(
        runner.source === 'cloud'
          ? 'workbench.runner_model_cloud'
          : 'workbench.runner_model_native'
      )
      const label = provider + name + ' · ' + source
      labels.set(model, label)
      return label
    }
  }, [catalog, modelsByKey, t])
  const unavailable = !routing.persistedModelSupported && !routing.loading && !routing.nativeLoading
  return (
    <div className="min-w-0 space-y-1.5 text-sm text-text-secondary">
      <label className="block space-y-1.5">
        <span>{t('workbench.agent_creator_model')}</span>
        <ModelSelector
          translate={(key, fallback, options) => t(key, { defaultValue: fallback, ...options })}
          isMobile={isMobile}
          emptyState={<p>{t('workbench.runner_no_models')}</p>}
          buttonAriaLabel={t('workbench.agent_creator_model')}
          buttonClassName="w-full"
          buttonTestId={testId ?? prefix + '-model'}
          models={catalog.models}
          selectedModel={catalog.byKey.get(modelValue) ?? null}
          selectedModelOptions={{}}
          field={{
            value: modelValue,
            grouped: false,
            getValue: catalog.getValue,
            getLabel,
            placeholder: routing.model
              ? routing.model.model_id +
                (unavailable ? ' · ' + t('workbench.runner_model_unavailable') : '')
              : t('workbench.agent_creator_model_placeholder'),
            defaultOption: selectionOnly
              ? undefined
              : { value: 'user_select', label: t('workbench.runner_user_select') },
          }}
          disabled={
            disabled ||
            routing.loading ||
            !environmentSelected ||
            (selectionOnly && !models.length && !routing.model)
          }
          onSelectModel={model => {
            if (!model) {
              routing.setModelMode('user_select')
              routing.setModel(null)
              return
            }
            const selected = modelsByKey.get(catalog.getValue(model))
            if (!selected) return false
            routing.setModelMode('fixed')
            routing.setModel(
              runnerModelIdentity({ ...selected, source: selected.source ?? 'native' })
            )
          }}
        />
      </label>
      {routing.cloudRefreshing && <p role="status">{t('workbench.cloud_models_loading')}</p>}
      {routing.cloudError && (
        <CatalogFailure
          message={
            deviceModelsAvailable
              ? [routing.cloudError, t('workbench.runner_device_models_available')].join(' ')
              : routing.cloudError
          }
          retry={routing.reloadCloudModels}
          disabled={disabled}
          blocking={!routing.valid}
          testId={prefix + '-retry-cloud-models'}
        />
      )}
      {chooseAtRuntime && (
        <p>
          {t(
            routing.executionPolicy?.mode === 'fixed'
              ? 'workbench.runner_model_at_fixed_runtime_hint'
              : 'workbench.runner_model_at_runtime_hint'
          )}
        </p>
      )}
      {!environmentSelected && <p>{t('workbench.runner_model_requires_environment')}</p>}
      {environmentSelected &&
        !routing.loading &&
        !routing.nativeLoading &&
        !routing.cloudRefreshing &&
        !routing.error &&
        (!routing.cloudError || canSpecifyDevice) &&
        routing.models.length === 0 &&
        !chooseAtRuntime && (
          <div
            className="space-y-2 text-sm text-text-secondary"
            role="status"
            data-testid={`${prefix}-model-empty`}
          >
            {!routing.cloudError && <p>{t('workbench.runner_no_models')}</p>}
            {canSpecifyDevice && (
              <>
                <p>{t('workbench.runner_automatic_native_hint')}</p>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`${prefix}-choose-device`}
                  disabled={disabled || routing.environmentLoading}
                  className="rounded-md px-2 py-1 text-text-primary underline underline-offset-4 outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/70 hover:bg-muted disabled:opacity-40"
                  onClick={() => routing.setEnvironmentPickerOpen(true)}
                >
                  {t('workbench.runner_specify_device')}
                </ControlButton>
              </>
            )}
          </div>
        )}
      {sources.length > 0 && (
        <ul
          aria-label={t('workbench.runner_model_sources')}
          className="max-h-24 space-y-1 overflow-y-auto break-words text-xs text-text-secondary"
          data-testid={`${prefix}-model-sources`}
        >
          {sources.map(({ environment, account }) => (
            <li key={environment.id}>
              {routing.executionPolicy?.mode === 'fixed' ? (
                t('workbench.runner_account_source', {
                  source: account || t('workbench.runner_account_unknown'),
                })
              ) : (
                <>
                  {environment.name} · {t(`workbench.runner_owner_${environment.owner_type}`)} ·{' '}
                  {account || t('workbench.runner_account_unknown')} ·{' '}
                  {t(`workbench.runner_status_${environment.status}`)}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {environmentSelected &&
        routing.modelMode === 'fixed' &&
        routing.model &&
        !routing.modelAvailable &&
        !routing.persistedModelSupported &&
        !routing.error &&
        !(routing.cloudError && routing.model.source === 'cloud') &&
        !(routing.nativeLoading && routing.model.source !== 'cloud') &&
        !routing.loading && (
          <p role="alert" className="text-xs text-destructive">
            {t('workbench.runner_model_conflict')}
          </p>
        )}
    </div>
  )
}

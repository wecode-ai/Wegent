import type { TemplateAgent } from './types'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { Button as ControlButton } from '../markdown/Button'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { runnerModelKey, type RunnerModelIdentity } from '../agent-form/runnerRouting'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import type { CollaborationLocale } from '../i18n'
import { templateMessages } from './messages'
import { createTemplateModelCatalog, createTemplateModelSources } from './templateModelCatalog'

export interface TemplateModelConfiguration {
  host: ProjectAgentConfigurationHost
  location: 'local' | 'cloud'
  projectId?: string
  workspaceEnvironment?: import('../types').CollaborationExecutionEnvironment
  environmentId?: string
}

export function TemplateModelSelection({
  runtime,
  configuration,
  locale,
  disabled,
  onChange,
  showRuntime = false,
  agentName,
  selectionKey = runtime,
  sources,
  showRefresh = true,
}: {
  runtime: TemplateAgent['runtime']
  configuration: TemplateModelConfiguration
  locale: CollaborationLocale
  disabled: boolean
  onChange(model: RunnerModelIdentity | undefined): void
  showRuntime?: boolean
  agentName?: string
  selectionKey?: string
  sources?: ReturnType<typeof createTemplateModelSources>
  showRefresh?: boolean
}) {
  const m = templateMessages[locale]
  const { host, projectId, environmentId, location, workspaceEnvironment } = configuration
  const source = useMemo(
    () =>
      createTemplateModelCatalog(
        sources ??
          createTemplateModelSources(runtime, {
            workspaceEnvironment,
            host,
            projectId,
            environmentId,
            location,
          }),
        runtime === 'acp'
      ),
    [runtime, workspaceEnvironment, host, projectId, environmentId, location, sources]
  )
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(notify, onChange),
    [source, onChange]
  )
  const { catalog, selected, loading, cloudLoading, error, cloudUnavailable } =
    useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)
  const options = useMemo(() => {
    const names = new Map<string, number>()
    const available = catalog.map(model => {
      const name = [model.label || model.model_id, model.account_label].filter(Boolean).join(' · ')
      if (runtime === 'acp') names.set(name, (names.get(name) ?? 0) + 1)
      return { model, name, key: runnerModelKey(model) }
    })
    return available.map(({ model, name, key }) => (
      <SelectItem
        key={key}
        value={key}
        disabled={model.source === 'cloud' && (cloudLoading || cloudUnavailable)}
      >
        {name}
        {(names.get(name) ?? 0) > 1 ? ' · ' + model.provider : ''}
      </SelectItem>
    ))
  }, [catalog, cloudLoading, cloudUnavailable, runtime])
  const runtimeLabel = {
    codex: 'Codex',
    claude_code: 'Claude Code',
    acp: 'ACP',
  }[runtime]
  const fieldLabel = agentName ?? (showRuntime ? `${m.agentModel} · ${runtimeLabel}` : m.agentModel)
  return (
    <section className="collaboration-template-create-section">
      <label className="collaboration-template-field">
        <span>{fieldLabel}</span>
        <SelectRoot
          disabled={disabled || loading || error}
          value={String(selected)}
          onValueChange={selectedValue => {
            if (selectedValue === null) return
            return source.select(selectedValue)
          }}
        >
          <SelectTrigger data-testid={`template-model-${selectionKey}`} />
          <SelectContent>
            <SelectItem value="">{m.chooseModel}</SelectItem>
            {options}
          </SelectContent>
        </SelectRoot>
      </label>
      {(loading || cloudLoading) && <p role="status">{m.loading}</p>}
      {!loading && !cloudLoading && !error && !cloudUnavailable && catalog.length === 0 && (
        <p>{m.noModels}</p>
      )}
      {error && <p role="alert">{m.modelLoadFailed}</p>}
      {!error && !loading && cloudUnavailable && <p role="status">{m.cloudModelsUnavailable}</p>}
      {showRefresh && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`template-model-refresh-${selectionKey}`}
          disabled={disabled || loading || cloudLoading}
          onClick={() => source.refresh()}
        >
          {runtime === 'acp' ? m.refreshModelList : m.refresh}
        </ControlButton>
      )}
    </section>
  )
}

export function createTemplateModelScope(configuration: TemplateModelConfiguration) {
  const sources = new Map(
    (['codex', 'claude_code', 'acp'] as const).map(
      runtime => [runtime, createTemplateModelSources(runtime, configuration)] as const
    )
  )
  return {
    configuration,
    sources,
    models: new Map<string, RunnerModelIdentity>(),
  }
}

export function TemplateModelFields({
  scope,
  targets,
  locale,
  disabled,
  onSelected,
}: {
  scope: ReturnType<typeof createTemplateModelScope>
  targets: [string, TemplateAgent][]
  locale: CollaborationLocale
  disabled: boolean
  onSelected?(): void
}) {
  let lastAcp: string | undefined
  for (const [key, agent] of targets) if (agent.runtime === 'acp') lastAcp = key
  return targets.map(([key, agent]) => (
    <TemplateModelSelection
      key={key}
      runtime={agent.runtime}
      selectionKey={key}
      agentName={agent.runtime === 'acp' ? agent.name : undefined}
      showRuntime={targets.length > 1}
      showRefresh={agent.runtime !== 'acp' || key === lastAcp}
      configuration={scope.configuration}
      sources={scope.sources.get(agent.runtime)}
      locale={locale}
      disabled={disabled}
      onChange={model => {
        if (model) {
          scope.models.set(key, model)
          onSelected?.()
        } else scope.models.delete(key)
      }}
    />
  ))
}

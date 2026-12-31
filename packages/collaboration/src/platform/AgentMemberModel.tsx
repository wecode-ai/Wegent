import { RunOptions } from './RunOptions'
import { useState, useMemo, useSyncExternalStore } from 'react'
import {
  runnerModelIdentity,
  runnerModelKey,
  type RunnerModelIdentity,
} from '../agent-form/runnerRouting'
import { runnerModelDisplayName } from '../agent-form/runnerModelCatalog'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import type { ProjectAgentConfigurationRecord } from '../project-agent-config/model'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import { createTemplateModelSources } from '../templates/templateModelCatalog'
import { ModelReferenceField } from '../controls/ModelReferenceField'
import { agentTeamMessages, type AgentTeamCopy } from './agentTeamMessages'

export interface MemberModelContext {
  agents: Map<string, ProjectAgentConfigurationRecord>
  saved: Map<string, RunnerModelIdentity | undefined>
  projectId: string
  location: 'local' | 'cloud'
  host: ProjectAgentConfigurationHost
}

export function AgentMemberModel({
  context,
  agent,
  copy,
  disabled,
  value,
  onChange,
}: {
  context: MemberModelContext
  agent: ProjectAgentConfigurationRecord
  copy: AgentTeamCopy
  disabled: boolean
  value?: RunnerModelIdentity
  onChange(value?: RunnerModelIdentity): void
}) {
  const fixed = agent.modelPolicy?.model
  const runtime = agent.executorType === 'external' ? null : (agent.executorType ?? fixed?.runtime)
  const environmentId = agent.executionPolicy?.environment_id
  const inherited = fixed?.model_id || agent.model
  const label = inherited ? copy.inherit + ' · ' + inherited : copy.inherit
  if (!agent.canEdit || agent.executorType === 'external')
    return (
      <div className="grid gap-1.5">
        <span>{copy.model}</span>
        <span>{value?.model_id ?? label}</span>
      </div>
    )
  return (
    <BindingModel
      {...{ context, label, copy, disabled, value, onChange, runtime, environmentId }}
    />
  )
}

export function BindingModel({
  context,
  label,
  copy,
  disabled,
  value,
  onChange,
  runtime,
  environmentId,
  inline = false,
}: {
  context: Pick<MemberModelContext, 'host' | 'projectId' | 'location'>
  label: string
  copy: AgentTeamCopy
  disabled: boolean
  value?: RunnerModelIdentity
  onChange(value?: RunnerModelIdentity): void
  runtime?: RunnerModelIdentity['runtime'] | null
  inline?: boolean
  environmentId?: string
}) {
  const { host, projectId, location } = context
  const [tool, setTool] = useState<RunnerModelIdentity['runtime']>(value?.runtime ?? 'codex')
  const executor = runtime ?? tool
  const sources = useMemo(
    () =>
      createTemplateModelSources(executor, {
        host,
        projectId,
        location,
        environmentId: host.listTemplateAgentModels ? environmentId : undefined,
      }),
    [host, projectId, location, environmentId, executor]
  )
  return (
    <>
      {!runtime && (
        <div className="grid gap-1.5">
          <span>{copy.executor}</span>
          <SelectField
            testId="agent-binding-executor"
            accessibleLabel={copy.executor}
            value={tool}
            disabled={disabled}
            options={[
              { value: 'codex', label: 'Codex' },
              { value: 'claude_code', label: 'Claude Code' },
              { value: 'acp', label: 'ACP' },
            ]}
            onChange={v => {
              setTool(v)
              if (!inline) onChange()
            }}
          />
        </div>
      )}
      <ModelOptions {...{ inline, sources, label, copy, disabled, value, onChange }} />
    </>
  )
}

function ModelOptions({
  inline,
  sources,
  label,
  copy,
  disabled,
  value,
  onChange,
}: {
  inline: boolean
  sources: ReturnType<typeof createTemplateModelSources>
  label: string
  copy: AgentTeamCopy
  disabled: boolean
  value?: RunnerModelIdentity
  onChange(value?: RunnerModelIdentity): void
}) {
  const { native, cloud } = sources
  useSyncExternalStore(native.subscribe, native.getSnapshot)
  useSyncExternalStore(cloud.subscribe, cloud.getSnapshot)
  const { catalog, models, error, cloudUnavailable, loading, cloudLoading } = sources.read()
  const key = value && runnerModelKey(value)
  const options = useMemo(
    () =>
      catalog.map(model => ({
        label:
          runnerModelDisplayName(model) + ' · ' + (model.cloud_model?.namespace ?? model.provider),
        id: runnerModelKey(model),
        source: model.source,
      })),
    [catalog]
  )
  return (
    <div className="grid gap-1.5">
      <span>{copy.model}</span>
      {inline ? (
        <div className="grid gap-1">
          <Button
            type="button"
            variant="ghost"
            className="justify-start"
            disabled={disabled}
            data-testid="project-model-inherit"
            onClick={() => onChange()}
          >
            {label}
          </Button>
          <RunOptions
            options={options}
            prefix="project-model"
            selected={key}
            copy={copy}
            disabled={disabled}
            onSelect={id => {
              const model = models.get(id)
              if (model) onChange(runnerModelIdentity(model))
            }}
          />
        </div>
      ) : (
        <ModelReferenceField
          locale={copy === agentTeamMessages['zh-CN'] ? 'zh-CN' : 'en'}
          defaultOption={{ value: 'inherit', label }}
          placeholder={value?.model_id}
          testId="agent-team-model"
          accessibleLabel={copy.model}
          disabled={disabled}
          options={options}
          value={key ?? 'inherit'}
          onChange={id => {
            const model = models.get(id)
            if (model) onChange(runnerModelIdentity(model))
            else if (id === 'inherit') onChange()
          }}
        />
      )}
      {(loading || cloudLoading) && <span role="status">{copy.loadingModels}</span>}
      {(error || cloudUnavailable) && (
        <div role="alert">
          {copy.modelFailed}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="agent-team-model-retry"
            onClick={() => {
              if (error) void native.reload()
              if (cloudUnavailable) void cloud.reload()
            }}
          >
            {copy.retry}
          </Button>
        </div>
      )}
    </div>
  )
}

import { useCallback, useMemo, useState } from 'react'
import type { AgentExecutionPolicy, AgentModelPolicy } from '../agent-form/runnerRouting'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import { BindingModel } from '../platform/AgentMemberModel'
import type { AgentTeamCopy } from '../platform/agentTeamMessages'
import { usePanelData } from '../platform/usePanelData'
import type { ProjectAgentConfigurationHost } from './types'

export type ProjectBinding = {
  executionPolicy: AgentExecutionPolicy
  modelPolicy: AgentModelPolicy
}

export const deferredBinding: ProjectBinding = {
  executionPolicy: { mode: 'user_select' },
  modelPolicy: { mode: 'user_select' },
}

interface Props {
  host: ProjectAgentConfigurationHost
  copy: AgentTeamCopy
  projectId: string
  busy: boolean
  value: ProjectBinding
  onChange(value: ProjectBinding): void
  offeredDevice?: boolean
  offeredModel?: boolean
}

export function ProjectBindingFields({
  host,
  copy,
  projectId,
  busy,
  value,
  onChange,
  offeredDevice,
  offeredModel,
}: Props) {
  const load = useCallback(
    () => host.listTemplateAgentEnvironments!(projectId, 'cloud'),
    [host, projectId]
  )
  const devices = usePanelData(load, Boolean(host.listTemplateAgentEnvironments))
  const { executionPolicy, modelPolicy } = value
  const environmentId = executionPolicy.environment_id
  const options = useMemo(() => {
    const choices = [
      { value: 'user_select', label: offeredDevice ? copy.offeredDevice : copy.choose },
      { value: 'project_pool', label: copy.projectPool },
    ]
    for (const device of devices.data ?? []) {
      if (device.can_use !== false) choices.push({ value: device.id, label: device.name })
    }
    if (environmentId && !choices.some(item => item.value === environmentId))
      choices.push({ value: environmentId, label: copy.unavailable })
    return choices
  }, [devices.data, copy, environmentId, offeredDevice])
  return (
    <div className="grid gap-3 py-2 text-sm sm:grid-cols-3">
      <div className="grid gap-1.5">
        <span>{copy.environment}</span>
        <SelectField
          testId="project-binding-device"
          accessibleLabel={copy.environment}
          value={environmentId ?? executionPolicy.mode}
          options={options}
          disabled={busy || devices.loading}
          onChange={id =>
            onChange({
              executionPolicy:
                id === 'user_select' || id === 'project_pool'
                  ? { mode: id }
                  : { mode: 'fixed', environment_id: id },
              modelPolicy:
                modelPolicy.model?.source === 'cloud' ? modelPolicy : deferredBinding.modelPolicy,
            })
          }
        />
        {devices.error !== undefined && (
          <div role="alert">
            {copy.environmentFailed}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="project-binding-retry"
              onClick={() => void devices.refresh()}
            >
              {copy.retry}
            </Button>
          </div>
        )}
      </div>
      <BindingModel
        context={{ host, projectId, location: 'cloud' }}
        label={offeredModel ? copy.offeredModel : copy.choose}
        copy={copy}
        environmentId={environmentId}
        disabled={busy}
        value={modelPolicy.model}
        onChange={model =>
          onChange({
            executionPolicy,
            modelPolicy: model ? { mode: 'fixed', model } : deferredBinding.modelPolicy,
          })
        }
      />
    </div>
  )
}

export function EditProjectBinding({
  initial,
  save,
  cancel,
  ...props
}: Omit<Props, 'value' | 'onChange' | 'busy'> & {
  initial: ProjectBinding
  save(value: ProjectBinding): Promise<void>
  cancel(): void
}) {
  const [changed, change] = useState<ProjectBinding>()
  const value = changed ?? initial
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function submit() {
    setBusy(true)
    setFailed(false)
    try {
      await save(value)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="grid gap-2 p-3">
      <ProjectBindingFields {...props} busy={busy} value={value} onChange={change} />
      {failed && <p role="alert">{props.copy.failed}</p>}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          data-testid="project-binding-cancel"
          variant="ghost"
          disabled={busy}
          onClick={cancel}
        >
          {props.copy.cancel}
        </Button>
        <Button
          type="button"
          data-testid="project-binding-save"
          variant="primary"
          disabled={busy || !changed}
          onClick={() => void submit()}
        >
          {props.copy.saveBinding}
        </Button>
      </div>
    </section>
  )
}

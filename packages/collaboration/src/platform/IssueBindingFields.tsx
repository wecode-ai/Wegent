// SPDX-License-Identifier: Apache-2.0
import { memo, useCallback, useState } from 'react'
import { Button } from '../markdown/Button'
import { SelectField } from '../controls/SelectField'
import type { CollaborationLocale } from '../i18n'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import { agentTeamMessages } from './agentTeamMessages'
import { BindingModel } from './AgentMemberModel'
import type { IssueAgentBinding, IssueAgentOffers } from './issueResources'
import type { PersonalIssuesApi } from './personalIssuesApi'
import { usePanelData } from './usePanelData'

export function useIssueBindings(issueId: string | null) {
  const [draft, setDraft] = useState<{
    id: string | null
    values: Map<number, IssueAgentBinding>
  }>()
  const bindings = draft?.id === issueId ? draft.values : undefined
  return {
    bindings,
    bind(team: number, value: IssueAgentBinding) {
      setDraft(before => ({
        id: issueId,
        values: new Map(before?.id === issueId ? before.values : undefined).set(team, value),
      }))
    },
    clear() {
      setDraft(undefined)
    },
  }
}

export interface IssueBindingHost {
  models: ProjectAgentConfigurationHost
  devices(): Promise<{ device_id: string; name: string; status?: string }[]>
  offers(team: number): Promise<IssueAgentOffers>
}

export function IssueBindingFields({
  host,
  locale,
  api,
  issueId,
  team,
  busy,
  value,
  onChange,
}: {
  host: IssueBindingHost
  locale: CollaborationLocale
  api: Pick<PersonalIssuesApi, 'getAgentBinding'>
  issueId: string | null
  team: number
  busy: boolean
  value?: IssueAgentBinding
  onChange(value: IssueAgentBinding): void
}) {
  const copy = agentTeamMessages[locale]
  const load = useCallback(async () => {
    const [devices, offers] = await Promise.all([
      host.devices(),
      issueId ? api.getAgentBinding(issueId, team) : host.offers(team),
    ])
    return {
      devices,
      offers,
      saved: 'binding' in offers ? (offers.binding as IssueAgentBinding | null) : undefined,
    }
  }, [host, api, issueId, team])
  const { data, error, refresh } = usePanelData(load)
  if (error)
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="issue-binding-retry"
        onClick={() => void refresh()}
      >
        {copy.environmentFailed} · {copy.retry}
      </Button>
    )
  if (!data) return <span role="status">{copy.loading}</span>
  return (
    <IssueBindingChoices
      host={host}
      locale={locale}
      devices={data.devices}
      offers={data.offers}
      draft={value ?? data.saved ?? defaultIssueBinding(data.offers)}
      busy={busy}
      onChange={onChange}
    />
  )
}

export function defaultIssueBinding(offers: IssueAgentOffers): IssueAgentBinding {
  return {
    executionDeviceId: '',
    model: null,
    personalDevice: !offers.offered_device,
    personalModel: !offers.offered_model,
  }
}

export type IssueRunHost = Pick<IssueBindingHost, 'devices' | 'models'>

export const IssueBindingChoices = memo(function IssueBindingChoices({
  host,
  locale,
  devices,
  offers,
  draft,
  busy,
  onChange,
}: {
  host: IssueRunHost
  locale: CollaborationLocale
  devices: Awaited<ReturnType<IssueBindingHost['devices']>>
  offers: IssueAgentOffers
  draft: IssueAgentBinding
  busy: boolean
  onChange(value: IssueAgentBinding): void
}) {
  const copy = agentTeamMessages[locale]
  const { offered_device: device, offered_model: model } = offers
  const choices = devices.map(item => ({ value: item.device_id, label: item.name }))
  const selected = draft.personalDevice ? draft.executionDeviceId || 'later' : 'shared'
  if (device) choices.unshift({ value: 'shared', label: device.name })
  choices.unshift({ value: 'later', label: copy.choose })
  if (!choices.some(entry => entry.value === selected))
    choices.push({ value: selected, label: copy.unavailable })
  return (
    <div className="grid gap-2 text-sm">
      <span>{copy.environment}</span>
      <SelectField
        testId="issue-run-device"
        accessibleLabel={copy.environment}
        disabled={busy}
        options={choices}
        value={selected}
        onChange={id =>
          onChange({
            ...draft,
            executionDeviceId: id === 'shared' || id === 'later' ? '' : id,
            personalDevice: id !== 'shared',
          })
        }
      />
      <BindingModel
        context={{ host: host.models, location: 'cloud', projectId: '' }}
        label={model?.name ?? copy.choose}
        copy={copy}
        disabled={busy}
        value={draft.personalModel ? (draft.model ?? undefined) : undefined}
        onChange={choice =>
          onChange({ ...draft, model: choice ?? null, personalModel: Boolean(choice) || !model })
        }
      />
    </div>
  )
})

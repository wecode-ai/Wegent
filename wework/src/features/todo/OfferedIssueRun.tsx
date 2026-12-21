import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError } from '@/api/http'
import type { AgentRun, IssueAgentOffers } from '@/api/agentResources'
import { BufferedChatInput } from '@/components/layout/BufferedChatInput'
import { Button } from '@/components/ui/button'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { StandInModelPicker } from './StandInComposer'
import { useStandInModels } from './useStandInModels'
import {
  offeredRunInput,
  selectedIssueOffers,
  type IssueRunSettingsDraft,
} from '@wegent/collaboration/platform'
import { Tooltip } from '@/components/ui/tooltip'

interface Props {
  offers: IssueAgentOffers
  settings: IssueRunSettingsDraft
  devices: DeviceInfo[]
  local: string
  busy: boolean
  onChange(value: IssueRunSettingsDraft): void
  composer?: { issueId: string; team: number; initialInput: string }
}

function terminal(run: AgentRun) {
  return ['completed', 'failed', 'cancelled'].includes(run.status)
}

const labels = {
  running: 'todo.running',
  completed: 'todo.state_completed',
  failed: 'todo.workflow_task_status_failed',
  cancelled: 'todo.workflow_task_status_cancelled',
} as const

const executionErrors = {
  remote_control_disabled: 'deviceConsent',
  agent_offer_changed: 'offerChanged',
  agent_shell_unavailable: 'shellUnavailable',
  agent_mcp_device_required: 'mcpDeviceRequired',
  agent_capabilities_unavailable: 'capabilitiesUnavailable',
} as const

type Failure = (typeof executionErrors)[keyof typeof executionErrors] | 'taskFailed'

function executionFailure(error: unknown): Failure {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'offerChanged'
    const code = error.errorCode
    if (typeof code === 'string' && Object.hasOwn(executionErrors, code))
      return executionErrors[code as keyof typeof executionErrors]
  }
  return 'taskFailed'
}

function observeRun(
  key: string,
  read: (run: string | undefined, signal: AbortSignal) => Promise<AgentRun | null>
) {
  // Recover the latest receipt once, then follow only that execution until it settles.
  let active: string | undefined
  const receipt = createAsyncResource(key, signal => read(active, signal), {
    refreshOnSubscribe: true,
    refreshIntervalMs: 2000,
    refreshIntervalMode: 'after-settle',
    refreshEnabled: () => Boolean(active),
    success: next => {
      active = next && !terminal(next) ? next.run_id : undefined
    },
    failure: () => {
      active = undefined
    },
  })
  return {
    ...receipt,
    follow(run: AgentRun) {
      active = run.run_id
      receipt.update(() => run)
    },
  }
}

export function OfferedIssueRun(props: Props) {
  const { offers, local, devices, composer } = props
  const { t } = useTranslation('common')
  const { services } = useWorkbench()
  const [choice, setChoice] = useState<IssueRunSettingsDraft>()
  const settings = useMemo(
    () =>
      choice ?? {
        personalDevice: !offers.offered_device,
        personalModel: !offers.offered_model,
        ...props.settings,
      },
    [choice, offers.offered_device, offers.offered_model, props.settings]
  )
  const selected = selectedIssueOffers(offers, settings)
  const { offered_device: runner, offered_model: provider } = selected
  const [message, setMessage] = useState(composer?.initialInput ?? '')
  const api = services.agentResourceApi
  const issue = composer?.issueId
  const team = composer?.team
  const receipt = useMemo(
    () =>
      api && issue && team
        ? observeRun(issue + ':' + team, (id, signal) =>
            id
              ? api.getIssueAgentRun(issue, team, id, signal)
              : api.latestIssueAgentRun(issue, team, signal)
          )
        : undefined,
    [api, issue, team]
  )
  const state = useSyncExternalStore(
    receipt?.subscribe ?? subscribeIdleResource,
    receipt?.getSnapshot ?? getIdleResourceSnapshot
  )
  const current = state.data
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const lock = useRef(false)
  const busy = props.busy || sending || Boolean(current && !terminal(current))
  const models = useStandInModels(services, settings, !provider, 'cloudOnly')
  const selectedDeviceId = runner ? null : settings.executionDeviceId
  const device = useMemo(
    () => findWorkbenchDevice(devices, selectedDeviceId),
    [devices, selectedDeviceId]
  )
  const model = settings.model ?? models.defaultIdentity
  const input = offeredRunInput(message, selected, device, model)
  const blocked =
    Boolean(receipt && (!state.settled || state.status === 'error')) ||
    !input ||
    (!provider && (models.loading || models.unavailable))
  const change = composer ? setChoice : props.onChange
  const deviceSelect = useMemo(
    () =>
      runner ? null : (
        <StandInDeviceSelect
          currentDeviceId={local}
          devices={devices}
          value={settings.executionDeviceId}
          disabled={busy}
          testId="issue-run-device"
          onChange={id => {
            if (id !== settings.executionDeviceId) change({ ...settings, executionDeviceId: id })
          }}
        />
      ),
    [runner, local, devices, settings, busy, change]
  )
  async function submit(text = message) {
    if (busy || !input || blocked || !text.trim() || lock.current || !composer || !api || !receipt)
      return false
    lock.current = true
    setSending(true)
    setFailure(null)
    try {
      // Confirm the displayed resources before repeating a run. The server
      // independently checks both grants again when accepting the request.
      if ((runner || provider) && (current || failure)) {
        const routing = await api.getIssueAgentRouting(composer.team)
        const latest = routing.offers && selectedIssueOffers(routing.offers, settings)
        if (
          !latest ||
          latest.offered_device?.grant_id !== runner?.grant_id ||
          latest.offered_model?.grant_id !== provider?.grant_id ||
          latest.offered_device?.name !== runner?.name ||
          latest.offered_model?.name !== provider?.name
        ) {
          setFailure('offerChanged')
          return false
        }
      }
      const next = await api.startIssueAgentRun(composer.issueId, composer.team, {
        ...input,
        message: text.trim(),
      })
      receipt.follow(next)
      return true
    } catch (error) {
      if (error instanceof ApiError && error.errorCode === 'agent_run_active') {
        await receipt.reload()
      } else {
        setFailure(executionFailure(error))
      }
      return false
    } finally {
      lock.current = false
      setSending(false)
    }
  }
  function resourceSource(kind: 'Device' | 'Model', personal: boolean) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={busy}
        data-testid={kind === 'Device' ? 'issue-run-device-source' : 'issue-run-model-source'}
        onClick={() =>
          change({
            ...settings,
            [kind === 'Device' ? 'personalDevice' : 'personalModel']: !personal,
          })
        }
      >
        {t('independentIssues.' + (personal ? 'useShared' : 'usePersonal') + kind)}
      </Button>
    )
  }
  const fields = (
    <>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">{t('standIn.device')}</span>
        {runner ? (
          <span data-testid="issue-run-device-readonly" className="truncate">
            {runner.name}
          </span>
        ) : (
          deviceSelect
        )}
        {offers.offered_device && resourceSource('Device', !runner)}
      </div>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">
          {t('workbench.harness_session_model_label')}
        </span>
        {provider ? (
          <span data-testid="issue-run-model-readonly" className="truncate">
            {provider.name}
          </span>
        ) : (
          <StandInModelPicker
            draft={settings}
            models={models}
            disabled={busy}
            buttonTestId="issue-run-model"
            menuClassName="z-critical"
            menuAlign="end"
            menuPlacement="above"
            onChange={update => change(update(settings))}
          />
        )}
        {offers.offered_model && resourceSource('Model', !provider)}
      </div>
      {!runner && device?.status !== 'online' && (
        <span role="alert" className="text-sm text-destructive">
          {t('workbench.standalone_chat_device_unavailable')}
        </span>
      )}
      {!provider && (models.error || (!models.loading && models.unavailable)) && (
        <div role="alert" className="text-sm text-destructive">
          {models.error || t('independentIssues.fixedModelUnavailable')}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={models.refresh}
            data-testid="issue-run-retry"
          >
            {t('workbench.retry')}
          </Button>
        </div>
      )}
    </>
  )
  if (!composer) return fields
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-end gap-3 p-3">
      {state.status === 'error' && receipt && (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          {t('independentIssues.receiptUnavailable')}
          <Button data-testid="issue-agent-run-refresh" onClick={receipt.reload} variant="outline">
            {t('workbench.retry')}
          </Button>
        </div>
      )}
      {current && (
        <section
          className="min-h-0 flex-1 overflow-auto"
          data-testid="issue-agent-run-receipt"
          data-run-id={current.run_id}
          data-status={current.status}
        >
          <span role="status" className="text-sm text-text-secondary">
            {terminal(current) && t('independentIssues.lastAgentRun') + ' · '}
            {t(labels[current.status])}
            <Tooltip label={current.run_id ?? ''} onlyWhenTruncated="not-full">
              <span> · #{current.run_id.slice(-8)}</span>
            </Tooltip>
          </span>
          {current.output && (
            <p className="mt-3 whitespace-pre-wrap break-words">{current.output}</p>
          )}
        </section>
      )}
      {current && terminal(current) && (
        <div className="border-t border-border pt-3 text-sm font-medium">
          {t('independentIssues.nextAgentRun')}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3 text-sm">{fields}</div>
      {failure && (
        <span role="alert" className="text-sm text-destructive">
          {t('independentIssues.' + failure)}
        </span>
      )}
      <BufferedChatInput
        value={message}
        onChange={setMessage}
        onSubmit={submit}
        clearOnSubmit={false}
        disabled={busy}
        submitDisabled={blocked}
        placeholder={t('todo.issue_task_composer_placeholder')}
        variant="desktop"
        presentation="configuration"
        inputTestId="issue-agent-run-input"
        submitButtonTestId="issue-agent-run-send"
        showSubmitButton
        submitLabel={t('todo.run')}
        showProjectWorkBar={false}
        showWorkspaceMenu={false}
        showExecutionTools={false}
      />
    </div>
  )
}

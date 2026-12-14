import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Button } from '@/components/ui/button'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import { AiChatModal } from './AiChatModal'
import { useStandInConversationModel } from './useStandInConversationModel'
import { selectedIssueRun, type IssueRunDraft, type IssueRunSession } from './issueRunDraft'
import type { IssueResourceInvitation } from '@wegent/collaboration/platform'
import { useMemo, useSyncExternalStore, type ComponentProps } from 'react'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { StandInModelPicker } from './StandInComposer'
import { useStandInModels } from './useStandInModels'

type Target = IssueResourceInvitation
type Settings = IssueRunDraft['settings']

function useIssueRun(
  session: IssueRunSession,
  resource: Target,
  draft?: Settings,
  fixedRouting?: boolean
) {
  const { state } = useWorkbench()
  const { t } = useTranslation('common')
  const team = resource.kind === 'agent' ? resource.id : undefined
  const local = useSyncExternalStore(session.local.subscribe, session.local.getSnapshot).data ?? ''
  const policySource = useMemo(
    () => createAsyncResource('issue-agent-routing', () => session.routing(team!, fixedRouting)),
    [team, session, fixedRouting]
  )
  const policy = useSyncExternalStore(
    team ? policySource.subscribe : subscribeIdleResource,
    policySource.getSnapshot
  )
  const environment = policy.data?.environment
  const fixed = useMemo(
    () =>
      environment ? state.devices?.find(device => String(device.id) === environment) : undefined,
    [state.devices, environment]
  )
  const model = policy.data?.model
  const pending = Boolean(team && fixedRouting !== false && !policy.settled)
  const chosen = draft?.executionDeviceId
  const conflict = useMemo(
    () =>
      fixed &&
      chosen &&
      chosen !== fixed.device_id &&
      findWorkbenchDevice(state.devices, chosen) !== fixed,
    [state.devices, chosen, fixed]
  )
  const error =
    policy.status === 'error'
      ? t('workbench.agent_editor_load_failed')
      : environment && (!fixed || fixed.status === 'offline' || conflict)
        ? t('independentIssues.fixedDeviceUnavailable')
        : undefined
  const preferred = state.user?.preferences?.default_execution_target
  const deviceId =
    pending || error ? '' : fixed?.device_id || draft?.executionDeviceId || preferred || local
  const settings: Settings = {
    enabled: true,
    version: 0,
    prompt: '',
    ...draft,
    executionDeviceId: deviceId,
    ...(model && { model, modelOptions: undefined }),
  }
  return {
    local,
    settings,
    devices: state.devices ?? [],
    fixed,
    model,
    pending,
    error,
    retry: () => {
      session.invalidate()
      void policySource.reload()
    },
  }
}

type ChatProps = ComponentProps<typeof AiChatModal> & {
  session: IssueRunSession
  settings?: Settings
}

export function IssueChat({
  resource,
  session,
  settings,
  ...props
}: ChatProps & { resource?: Target }) {
  return resource ? (
    <NewIssueChat {...props} session={session} resource={resource} settings={settings} />
  ) : (
    <AiChatModal {...props} />
  )
}

function NewIssueChat({
  resource,
  session,
  settings: draft,
  ...props
}: ChatProps & { resource: Target }) {
  const { services } = useWorkbench()
  const { t } = useTranslation('common')
  const { settings, model, pending, error, retry } = useIssueRun(session, resource, draft)
  const controls = useStandInConversationModel(
    services,
    settings,
    Boolean(settings.executionDeviceId)
  )
  return (
    <>
      {error && <RunError error={error} retry={retry} />}
      <AiChatModal
        {...props}
        resolveDeviceId={async () => {
          if (!settings.executionDeviceId)
            throw new Error(error || t('workbench.standalone_chat_device_unavailable'))
          return settings.executionDeviceId
        }}
        modelControls={{
          ...controls,
          ...(model && { models: controls.selectedModel ? [controls.selectedModel] : [] }),
          ...(error && { loading: false, unavailable: true, error }),
          ...(pending && { loading: true }),
        }}
      />
    </>
  )
}

function RunError({ error, retry }: { error: string; retry(): void }) {
  const { t } = useTranslation('common')
  return (
    <div role="alert" className="w-full text-sm text-destructive">
      {error}
      <Button data-testid="issue-run-retry" type="button" variant="ghost" size="sm" onClick={retry}>
        {t('workbench.retry')}
      </Button>
    </div>
  )
}

export function IssueRunSettings({
  session,
  busy,
  resource,
  fixedRouting,
  draft,
  onChange,
}: {
  session: IssueRunSession
  busy: boolean
  resource: Target
  fixedRouting?: boolean
  draft?: IssueRunDraft
  onChange(draft: IssueRunDraft): void
}) {
  const { services } = useWorkbench()
  const { t } = useTranslation('common')
  const { local, settings, devices, fixed, model, pending, error, retry } = useIssueRun(
    session,
    resource,
    selectedIssueRun(draft, resource),
    fixedRouting
  )
  const { executionDeviceId } = settings
  const models = useStandInModels(services, settings, Boolean(executionDeviceId))
  if (pending) return <span role="status">{t('independentIssues.loading')}</span>
  if (error) return <RunError error={error} retry={retry} />
  return (
    <>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">{t('standIn.device')}</span>
        <StandInDeviceSelect
          currentDeviceId={local}
          devices={devices}
          value={executionDeviceId}
          readOnly={Boolean(fixed)}
          disabled={busy || Boolean(fixed)}
          testId="issue-run-device"
          onChange={deviceId => {
            if (deviceId !== executionDeviceId)
              onChange({
                resource,
                settings: { enabled: true, version: 0, prompt: '', executionDeviceId: deviceId },
              })
          }}
        />
      </div>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">
          {t('workbench.harness_session_model_label')}
        </span>
        <StandInModelPicker
          draft={settings}
          models={models}
          disabled={busy || !executionDeviceId || Boolean(model)}
          buttonTestId="issue-run-model"
          menuClassName="z-critical"
          menuAlign="end"
          menuPlacement="above"
          onChange={update => onChange({ resource, settings: update(settings) })}
        />
      </div>
      {models.error && (
        <div role="alert" className="w-full text-sm text-destructive">
          {models.error}
        </div>
      )}
    </>
  )
}

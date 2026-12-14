import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Button } from '@/components/ui/button'
import type { ConversationModelControls } from '@/components/layout/workspace-panels/conversationModelControls'
import { useStandInConversationModel } from './useStandInConversationModel'
import {
  resolveIssueRunTarget,
  selectedIssueRun,
  type IssueConversationRun,
  type IssueRunDraft,
  type IssueRunSession,
} from './issueRunDraft'
import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { StandInModelPicker } from './StandInComposer'
import { useStandInModels } from './useStandInModels'

type Target = IssueRunDraft['resource']
type Settings = IssueRunDraft['settings']

const problemLabels = {
  policy: 'independentIssues.routingLoadFailed',
  local: 'independentIssues.localDeviceLoadFailed',
  workspace: 'independentIssues.selectWorkspace',
  mismatch: 'independentIssues.workspaceDeviceMismatch',
  stale: 'independentIssues.fixedDeviceChanged',
  unavailable: 'independentIssues.fixedDeviceUnavailable',
} as const

function useIssueRun(
  session: IssueRunSession,
  resource: Target,
  draft?: Settings,
  fixedRouting?: boolean,
  projectDevice?: string | null
) {
  const { state } = useWorkbench()
  const { t } = useTranslation('common')
  const team = fixedRouting === false ? null : resource.team_id
  const identity = useSyncExternalStore(session.local.subscribe, session.local.getSnapshot)
  const local = identity.data ?? ''
  const policySource = useMemo(
    () => createAsyncResource('issue-agent-routing', () => session.routing(team!)),
    [team, session]
  )
  const policy = useSyncExternalStore(
    team ? policySource.subscribe : subscribeIdleResource,
    policySource.getSnapshot
  )
  const environment = policy.data?.environment
  const model = policy.data?.model
  const routingPending = Boolean(team && (policy.status === 'idle' || policy.status === 'loading'))
  const fallback = state.user?.preferences?.default_execution_target || local
  const target = useMemo(
    () => resolveIssueRunTarget(state.devices ?? [], environment, draft, projectDevice, fallback),
    [state.devices, environment, draft, projectDevice, fallback]
  )
  const routingProblem = routingPending
    ? undefined
    : policy.status === 'error'
      ? 'policy'
      : target.problem
  const needsLocal = !routingPending && !routingProblem && !target.deviceId
  const pending =
    routingPending || (needsLocal && (identity.status === 'idle' || identity.status === 'loading'))
  const problem = needsLocal && identity.status === 'error' ? 'local' : routingProblem
  const error = problem ? t(problemLabels[problem]) : undefined
  const settings: Settings = {
    enabled: true,
    version: 0,
    prompt: '',
    ...target.draft,
    executionDeviceId: pending || error ? '' : (target.deviceId ?? ''),
    ...(model && { model, modelOptions: undefined }),
  }
  return {
    local,
    settings,
    devices: state.devices ?? [],
    fixed: target.fixed,
    stale: problem === 'stale',
    model,
    pending,
    deviceLocked: routingPending || Boolean(routingProblem || target.fixed),
    error,
    retry:
      problem === 'local'
        ? session.local.reload
        : problem === 'workspace' || problem === 'mismatch'
          ? undefined
          : policySource.reload,
  }
}

export interface IssueComposerControls {
  deviceId: string
  resolveDeviceId(): Promise<string | undefined>
  modelControls: ConversationModelControls
}

export function IssueRunComposer({
  run,
  projectDevice,
  children,
}: {
  run: IssueConversationRun
  projectDevice?: string | null
  children(controls: IssueComposerControls): ReactNode
}) {
  const { services } = useWorkbench()
  const { t } = useTranslation('common')
  const { settings, model, pending, error, retry, stale } = useIssueRun(
    run.session,
    run.resource,
    run.draft,
    undefined,
    projectDevice
  )
  const deviceId = settings.executionDeviceId
  const controls = useStandInConversationModel(services, settings, Boolean(deviceId))
  return (
    <>
      {error && <RunError error={error} retry={retry} reset={stale ? run.reset : undefined} />}
      {children({
        deviceId,
        resolveDeviceId: async () => {
          if (!deviceId) throw new Error(error || t('workbench.standalone_chat_device_unavailable'))
          // A project launch already carries its exact workspace, including the device.
          return projectDevice === undefined ? deviceId : undefined
        },
        modelControls: {
          ...controls,
          ...(model && { models: controls.selectedModel ? [controls.selectedModel] : [] }),
          ...(error && { loading: false, unavailable: true, error }),
          ...(pending && { loading: true }),
        },
      })}
    </>
  )
}

function RunError({ error, retry, reset }: { error: string; retry?(): void; reset?(): void }) {
  const { t } = useTranslation('common')
  return (
    <div role="alert" className="w-full text-sm text-destructive">
      {error}
      {(reset || retry) && (
        <Button
          data-testid={reset ? 'issue-run-reset' : 'issue-run-retry'}
          type="button"
          variant="ghost"
          size="sm"
          onClick={reset ?? retry}
        >
          {reset ? t('independentIssues.useFixedDevice') : t('workbench.retry')}
        </Button>
      )}
    </div>
  )
}

export function IssueRunSettings({
  session,
  busy,
  resource,
  fixedRouting,
  draft,
  reset,
  onChange,
}: {
  session: IssueRunSession
  busy: boolean
  resource: Target
  fixedRouting?: boolean
  draft?: IssueRunDraft
  reset(): void
  onChange(draft: IssueRunDraft): void
}) {
  const { services } = useWorkbench()
  const { t } = useTranslation('common')
  const { local, settings, devices, fixed, model, pending, deviceLocked, error, retry, stale } =
    useIssueRun(session, resource, selectedIssueRun(draft, resource), fixedRouting)
  const { executionDeviceId } = settings
  const models = useStandInModels(services, settings, Boolean(executionDeviceId))
  return (
    <>
      {pending && <span role="status">{t('independentIssues.loading')}</span>}
      {error && <RunError error={error} retry={retry} reset={stale ? reset : undefined} />}
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">{t('standIn.device')}</span>
        <StandInDeviceSelect
          currentDeviceId={local}
          devices={fixed ? [fixed] : devices}
          value={fixed?.device_id ?? executionDeviceId}
          readOnly={Boolean(fixed)}
          disabled={busy || deviceLocked}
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

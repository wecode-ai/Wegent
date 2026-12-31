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
import { OfferedIssueRun } from './OfferedIssueRun'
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
  projectDevice?: string | null,
  issueId?: string
) {
  const { state } = useWorkbench()
  const { t } = useTranslation('common')
  const team = fixedRouting === false && !issueId ? null : resource.team_id
  const kind = resource.kind
  const identity = useSyncExternalStore(session.local.subscribe, session.local.getSnapshot)
  const local = identity.data ?? ''
  const policySource = useMemo(
    () =>
      createAsyncResource('issue-agent-routing', () =>
        session.routing(team!, kind, projectDevice === undefined ? issueId : undefined)
      ),
    [team, kind, session, projectDevice, issueId]
  )
  const policy = useSyncExternalStore(
    team ? policySource.subscribe : subscribeIdleResource,
    policySource.getSnapshot
  )
  const environment = policy.data?.environment
  const defaults =
    kind === 'agent' && projectDevice === undefined && !policy.data?.offers
      ? policy.data
      : undefined
  const fixedModel = defaults ? undefined : policy.data?.model
  const routingPending = Boolean(team && (policy.status === 'idle' || policy.status === 'loading'))
  const fallback = state.user?.preferences?.default_execution_target || local
  const saved = draft ?? policy.data?.binding
  const target = useMemo(
    () =>
      resolveIssueRunTarget(
        state.devices ?? [],
        environment,
        saved,
        projectDevice,
        fallback,
        defaults
      ),
    [state.devices, environment, saved, projectDevice, fallback, defaults]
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
    model: target.defaultModel,
    ...target.draft,
    // Keep the device catalog subscribed while rechecking a known policy.
    executionDeviceId: (pending && !policy.data) || error ? '' : (target.deviceId ?? ''),
    ...(fixedModel && { model: fixedModel, modelOptions: undefined }),
  }
  return {
    local,
    offers: policy.status === 'ready' ? policy.data?.offers : undefined,
    settings,
    devices: state.devices ?? [],
    fixed: target.fixed,
    stale: problem === 'stale',
    fixedModel,
    boundProvider: fixedModel?.runtime === 'acp' ? fixedModel.provider : null,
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

function useRunFeedback(
  route: ReturnType<typeof useIssueRun>,
  catalog: Pick<ConversationModelControls, 'loading' | 'unavailable' | 'error'> & {
    retryCatalog(): void
  },
  reset: () => void
) {
  const { t } = useTranslation('common')
  const missing = route.settings.model && !catalog.loading && catalog.unavailable
  const error = route.pending
    ? null
    : route.error ||
      (missing
        ? t(route.fixedModel ? 'independentIssues.fixedModelUnavailable' : 'operation_errors.model')
        : catalog.error)
  const retryCatalog = () => {
    if (missing) void route.retry?.()
    catalog.retryCatalog()
  }
  const retry = route.stale ? reset : route.error ? route.retry : retryCatalog
  return {
    error,
    action:
      error && retry ? (
        <Button
          data-testid={route.stale ? 'issue-run-reset' : 'issue-run-retry'}
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={retry}
        >
          {route.stale ? t('independentIssues.useFixedDevice') : t('workbench.retry')}
        </Button>
      ) : null,
  }
}

export interface IssueComposerControls {
  deviceId: string
  composerHeader: ReactNode
  resolveDeviceId(): Promise<string | undefined>
  modelControls: ConversationModelControls
}

export function IssueRunComposer({
  run,
  issueId,
  initialInput,
  projectDevice,
  children,
}: {
  run: IssueConversationRun
  issueId: string
  initialInput: string
  projectDevice?: string | null
  children(controls: IssueComposerControls): ReactNode
}) {
  const { services } = useWorkbench()
  const { t } = useTranslation('common')
  const route = useIssueRun(run.session, run.resource, run.draft, undefined, projectDevice, issueId)
  const deviceId = route.pending ? '' : route.settings.executionDeviceId
  const controls = useStandInConversationModel(services, route.settings, {
    active: Boolean(!route.offers && route.settings.executionDeviceId),
    boundProvider: route.boundProvider,
  })
  const { error, action } = useRunFeedback(route, controls, run.reset)
  if (route.offers && run.resource.team_id)
    return (
      <OfferedIssueRun
        key={issueId + '-' + run.resource.team_id}
        offers={route.offers}
        local={route.local}
        settings={route.settings}
        devices={route.devices}
        busy={route.pending}
        onChange={run.reset}
        composer={{ issueId, team: run.resource.team_id, initialInput }}
      />
    )
  return children({
    deviceId,
    resolveDeviceId: async () => {
      if (!deviceId) throw new Error(error || t('workbench.standalone_chat_device_unavailable'))
      // A project launch already carries its exact workspace, including the device.
      return projectDevice === undefined ? deviceId : undefined
    },
    composerHeader: action,
    modelControls: {
      ...controls,
      error,
      ...(route.fixedModel && { models: controls.selectedModel ? [controls.selectedModel] : [] }),
      ...(route.error && { loading: false, unavailable: true }),
      ...(route.pending && { loading: true }),
    },
  })
}

export function IssueRunSettings({
  issueId,
  session,
  busy,
  resource,
  fixedRouting,
  draft,
  reset,
  onChange,
}: {
  issueId?: string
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
  const route = useIssueRun(
    session,
    resource,
    selectedIssueRun(draft, resource),
    fixedRouting,
    undefined,
    issueId
  )
  const { local, settings, devices, fixed, fixedModel, pending, deviceLocked } = route
  const { executionDeviceId } = settings
  const models = useStandInModels(
    services,
    settings,
    Boolean(!route.offers && executionDeviceId),
    undefined,
    route.boundProvider
  )
  const { error, action } = useRunFeedback(route, models, reset)
  if (route.offers)
    return (
      <OfferedIssueRun
        offers={route.offers}
        local={local}
        settings={settings}
        devices={devices}
        busy={busy || pending}
        onChange={settings => onChange({ resource, settings })}
      />
    )
  return (
    <>
      {pending && <span role="status">{t('independentIssues.loading')}</span>}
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
          disabled={busy || pending || !executionDeviceId || Boolean(fixedModel)}
          buttonTestId="issue-run-model"
          menuClassName="z-critical"
          menuAlign="end"
          menuPlacement="above"
          onChange={update => onChange({ resource, settings: update(settings) })}
        />
      </div>
      {error && (
        <div role="alert" className="w-full text-sm text-destructive">
          {error}
          {action}
        </div>
      )}
    </>
  )
}

import { STAND_IN_DINGTALK_PROVIDER, type StandInRole } from '@/api/personalStandIn'
import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import {
  EmbeddedAutomations,
  type AutomationNavigationHandle,
} from '@/features/dsh-runtime/EmbeddedAutomations'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import type { CollaborationProject, TagDraftStore } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Clock, Folder, GitBranch, Loader2, Mail, MessageSquare } from 'lucide-react'
import {
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from 'react'
import { StandInConnectionCatalog } from './StandInConnectionCatalog'
import { ConnectionScopeNavigation } from './connectionScopeNavigation'
import { StandInConnectionForm } from './StandInConnectionForm'
import { ConnectionFixedTrigger } from './ConnectionScopeFields'
import { StandInConnectionHeader } from './StandInConnectionHeader'
import { StandInConnections, type StandInProjectNavigationHandle } from './StandInConnections'
import {
  connectionConfigurationChanges,
  createConnectionSettingsModel,
  hasConnectionDraft,
  providerPackageName,
  rebaseConnectionDraft,
} from './standInConnectionSettingsModel'
import { EMAIL_PROVIDER, StandInEmailConnections } from './StandInEmailConnections'
import { GIT_CONNECTION_PREFIX, StandInGitConnections } from './StandInGitConnections'
import { StandInSourceConnections } from './StandInSourceConnections'
import { readCachedManagedAuthState } from './sourceConnectionsModel'
import { effectiveProjectSource } from './standInProjects'

export interface StandInConnectionNavigationHandle extends AutomationNavigationHandle {
  /** True means the source editor already confirmed discarding unsaved changes. */
  requestLeave(action: (discarded?: boolean) => void): void
  back(): void
  discardScope(): void
  returnToScopeList(): void
}

export function StandInConnectionSettings({
  role,
  projects,
  api,
  deviceId,
  localDeviceId,
  disabled,
  onChange,
  focusedProjectId,
  scheduling,
  onScheduleDirtyChange,
  onScheduleEditorOpenChange,
  tagDraft,
  initialCalendar = false,
  onCalendarViewChange,
  onDetailViewChange,
  onDetailTitleChange,
  hideHeading = false,
  showPendingStatus = true,
  savedConfiguration,
  projectScopeConfigured,
  ref,
  onNavigate,
}: {
  role: StandInRole
  projects: CollaborationProject[]
  api?: StandInExecutorApi
  deviceId: string
  localDeviceId: string
  disabled: boolean
  onChange(role: StandInRole): void
  focusedProjectId?: string
  scheduling?: { userId: number; roleId: string }
  onScheduleDirtyChange?(dirty: boolean): void
  onScheduleEditorOpenChange?(open: boolean): void
  tagDraft?: TagDraftStore
  initialCalendar?: boolean
  onCalendarViewChange?(open: boolean): void
  onDetailViewChange?(open: boolean): void
  onDetailTitleChange?(title: string | null, view: string | null, scopeTitle: string | null): void
  hideHeading?: boolean
  showPendingStatus?: boolean
  savedConfiguration?: Pick<StandInRole, 'connections' | 'collaboration' | 'calendar'>
  projectScopeConfigured?: boolean
  ref?: Ref<StandInConnectionNavigationHandle>
  onNavigate?(action: () => void): void
}) {
  const { t, i18n } = useTranslation('common')
  const user = useContext(CloudConnectionContext)?.user
  const weworkAccount = (
    <p className="text-sm">
      {user?.user_name || user?.email || t('standIn.workspace.connection_wework_account')}
    </p>
  )
  const timeTitle = t('standIn.workspace.time_connection')
  const projectsTitle = t('standIn.personal.collaboration')
  const unavailableTitle = t('standIn.workspace.connection_unavailable')
  const input = useMemo(
    () => ({
      api,
      deviceId,
      locale: i18n.language,
      timeTitle,
      projectsTitle,
      unavailableTitle,
      onScheduleDirtyChange,
      onCalendarViewChange,
      onDetailViewChange,
      onDetailTitleChange,
    }),
    [
      api,
      deviceId,
      i18n.language,
      timeTitle,
      projectsTitle,
      unavailableTitle,
      onScheduleDirtyChange,
      onCalendarViewChange,
      onDetailViewChange,
      onDetailTitleChange,
    ]
  )
  const [model] = useState(() => createConnectionSettingsModel(input, initialCalendar))
  const subscribe = useCallback(
    (listener: () => void) => model.subscribe(listener, input),
    [model, input]
  )
  const state = useSyncExternalStore(subscribe, model.getSnapshot, model.getSnapshot)
  const { view } = state
  const matches = state.api === api && state.deviceId === deviceId && state.locale === i18n.language
  const providers = matches ? state.providers : []
  const loading = view !== 'time' && (matches ? state.loading : Boolean(api))
  const visibleError = matches ? state.error : null
  const provider = matches ? state.provider : undefined
  const scopeEditor =
    view === 'projects' ||
    view === 'time' ||
    view === STAND_IN_DINGTALK_PROVIDER ||
    view === EMAIL_PROVIDER ||
    Boolean(view?.startsWith(GIT_CONNECTION_PREFIX)) ||
    Boolean(provider?.channel === 'email' || provider?.resourceSelection === 'list')
  const setView = model.setView
  const [scheduleEditorOpen, setScheduleEditorOpen] = useState(false)
  const scheduleEditorChanged = useCallback(
    (open: boolean, dirty: boolean) => {
      setScheduleEditorOpen(open)
      if (model.getSnapshot().view === 'time')
        model.setScopeTitle(open ? t('standIn.workspace.connection_schedule_title') : null)
      model.setScheduleDirty(dirty)
      onScheduleEditorOpenChange?.(open)
    },
    [model, onScheduleEditorOpenChange, t]
  )
  const setEmailDirty = model.setEmailDirty
  const calendarRef = useRef<AutomationNavigationHandle>(null)
  const emailRef = useRef<AutomationNavigationHandle>(null)
  const projectRef = useRef<StandInProjectNavigationHandle>(null)
  const scopeList = useRef<(() => void) | null>(null)
  const wizardStart = useRef<{ view: string; role: StandInRole } | null>(null)
  const [pendingBackDiscard, setPendingBackDiscard] = useState<'scope' | 'provider' | null>(null)
  const scopeNavigation = {
    list: scopeList,
    setTitle(title: string | null) {
      if (title && view) {
        wizardStart.current ??= { view, role }
      } else if (wizardStart.current) {
        const start = wizardStart.current
        wizardStart.current = null
        tagDraft?.set('')
        if (hasConnectionDraft(role, start.role, start.view)) {
          onChange(rebaseConnectionDraft(role, start.role, start.role, start.view))
        }
      }
      model.setScopeTitle(title)
    },
  }
  const requestLeave = (action: (discarded?: boolean) => void) => {
    const editor = calendarRef.current ?? emailRef.current
    if (projectRef.current) projectRef.current.requestLeave(action)
    else if (editor) editor.requestLeave(() => action(false))
    else action(false)
  }
  const leaveScopeWizard = () => {
    scopeList.current?.()
  }
  const leaveProviderView = () => {
    requestLeave(() => {
      if (view && savedConfiguration && hasConnectionDraft(role, savedConfiguration, view)) {
        onChange({ ...role, ...connectionConfigurationChanges(role, savedConfiguration, view) })
      }
      setView(null)
    })
  }
  useImperativeHandle(ref, () => ({
    returnToScopeList() {
      wizardStart.current = null
      scopeList.current?.()
    },
    discardScope() {
      if (scheduleEditorOpen && calendarRef.current?.returnToList) {
        calendarRef.current.returnToList()
        return
      }
      if (scopeList.current) {
        leaveScopeWizard()
        return
      }
      leaveProviderView()
    },
    back() {
      if (scheduleEditorOpen && calendarRef.current?.returnToList) {
        calendarRef.current.returnToList()
        return
      }
      if (scopeList.current) {
        const start = wizardStart.current
        const dirtyScope =
          Boolean(start && hasConnectionDraft(role, start.role, start.view)) ||
          Boolean(tagDraft?.getDirtySnapshot())
        if (dirtyScope) {
          setPendingBackDiscard('scope')
          return
        }
        leaveScopeWizard()
        return
      }
      if (
        !projectRef.current &&
        !emailRef.current &&
        view &&
        savedConfiguration &&
        hasConnectionDraft(role, savedConfiguration, view)
      ) {
        setPendingBackDiscard('provider')
        return
      }
      leaveProviderView()
    },
    requestLeave(action) {
      requestLeave(action)
    },
  }))
  const collaboration = effectiveProjectSource(role.collaboration)
  const calendarPolicy = role.calendar?.policy
  const updatesCurrentScope = hasConnectionDraft(role, savedConfiguration, view)
  const hasScope =
    view === 'projects'
      ? collaboration.allProjects ||
        collaboration.projects.length > 0 ||
        collaboration.includeParticipatingIssues ||
        collaboration.includeIndependentIssues
      : Boolean(view && role.connections?.some(row => row.providerId === view))
  const receiving = view === 'projects' ? collaboration.enabled : role.enabled
  const scopeStatus =
    view && view !== 'time' && !updatesCurrentScope
      ? !hasScope
        ? 'standIn.workspace.connection_not_configured'
        : !receiving
          ? 'standIn.workspace.connection_receiving_paused'
          : 'standIn.workspace.connection_configured'
      : null
  const status =
    updatesCurrentScope && showPendingStatus ? (
      <p
        role="status"
        data-testid="stand-in-connections-pending"
        className="text-sm text-text-secondary"
      >
        {t('standIn.workspace.connection_pending')}
      </p>
    ) : scopeStatus ? (
      <p
        role="status"
        data-testid="stand-in-connection-scope-status"
        className="text-sm text-text-secondary"
      >
        {t(scopeStatus)}
      </p>
    ) : null
  const detailHeader =
    view === 'time'
      ? { icon: Clock, title: timeTitle }
      : view === 'projects'
        ? { icon: Folder, title: projectsTitle }
        : provider
          ? {
              icon:
                provider.channel === 'email' || provider.id === EMAIL_PROVIDER
                  ? Mail
                  : provider.channel === 'git' || provider.id.startsWith(GIT_CONNECTION_PREFIX)
                    ? GitBranch
                    : MessageSquare,
              title: provider.displayName,
            }
          : null
  const install = model.install
  const enableDependencies = model.enableDependencies
  const enablePlugin = model.enablePlugin
  const installing = matches && state.installing
  const enabling = matches && state.enabling
  const pendingOperations = matches ? state.pendingOperations : undefined
  return (
    <ConnectionScopeNavigation value={scopeNavigation}>
      <section
        className={view === 'time' ? 'flex min-h-0 flex-1 flex-col gap-3' : 'space-y-3'}
        data-testid="stand-in-connection-settings"
      >
        {scopeEditor && onDetailTitleChange ? null : detailHeader ? (
          <StandInConnectionHeader {...detailHeader}>{status}</StandInConnectionHeader>
        ) : (
          status
        )}
        {scopeEditor &&
          onDetailTitleChange &&
          (updatesCurrentScope ||
            scopeStatus === 'standIn.workspace.connection_receiving_paused') &&
          status}
        {view ? (
          <>
            {view === 'time' && scheduling ? (
              <div
                className="flex min-h-0 flex-1 flex-col gap-4"
                data-testid="stand-in-calendar-connection"
              >
                <StandInConnectionForm
                  compact
                  account={weworkAccount}
                  fillScope={scheduleEditorOpen}
                  scope={
                    <>
                      {!scheduleEditorOpen && (
                        <h4 className="text-sm font-medium">
                          {t('standIn.workspace.connection_schedule_title')}
                        </h4>
                      )}
                      <EmbeddedAutomations
                        ref={calendarRef}
                        onNavigate={onNavigate}
                        standInOwner={scheduling}
                        standInDeviceId={deviceId}
                        onEditorChange={scheduleEditorChanged}
                      />
                    </>
                  }
                  processing={
                    !scheduleEditorOpen && (
                      <div className="space-y-2 border-t border-border pt-2">
                        <ConnectionFixedTrigger
                          label={t('standIn.workspace.connection_trigger')}
                          value={t(
                            calendarPolicy?.automatic === false
                              ? 'standIn.workspace.schedule_paused'
                              : 'standIn.workspace.connection_schedule_trigger'
                          )}
                        />
                        {calendarPolicy?.automatic === false && (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-sm text-text-secondary">
                              {t('standIn.workspace.schedule_paused_help')}
                            </p>
                            <ControlButton
                              variant="outline"
                              size="sm"
                              type="button"
                              data-testid="stand-in-calendar-resume"
                              disabled={disabled}
                              onClick={() =>
                                onChange({
                                  ...role,
                                  calendar: { policy: { ...calendarPolicy, automatic: true } },
                                })
                              }
                            >
                              {t('standIn.workspace.schedule_resume')}
                            </ControlButton>
                          </div>
                        )}
                        <SettingsRow
                          className="px-0"
                          label={t('standIn.workspace.schedule_ask_before_act')}
                          description={t('standIn.workspace.schedule_ask_before_act_help')}
                        >
                          <SettingsSwitch
                            data-testid="stand-in-calendar-policy-ask-before-act"
                            aria-label={t('standIn.workspace.schedule_ask_before_act')}
                            disabled={disabled}
                            checked={calendarPolicy?.askBeforeAct ?? false}
                            onCheckedChange={askBeforeAct =>
                              onChange({
                                ...role,
                                calendar: {
                                  policy: {
                                    automatic: calendarPolicy?.automatic ?? true,
                                    askBeforeAct,
                                  },
                                },
                              })
                            }
                          />
                        </SettingsRow>
                      </div>
                    )
                  }
                />
              </div>
            ) : view === 'projects' ? (
              <StandInConnections
                ref={projectRef}
                account={weworkAccount}
                savedSource={savedConfiguration?.collaboration}
                tagDraft={tagDraft}
                role={role}
                projects={projects}
                allowLocalProjects={deviceId === localDeviceId}
                focusedProjectId={focusedProjectId}
                disabled={disabled}
                onChange={onChange}
              />
            ) : provider && api ? (
              <>
                {matches &&
                  state.installed &&
                  !['ready', 'auth_required'].includes(provider.availability.status) && (
                    <p
                      role="status"
                      data-testid="stand-in-connection-installed"
                      className="text-sm text-text-secondary"
                    >
                      {t('standIn.workspace.connection_dependency_installed')}
                    </p>
                  )}
                {matches &&
                  state.accountLoading &&
                  !['ready', 'auth_required'].includes(provider.availability.status) && (
                    <p
                      role="status"
                      data-testid="stand-in-connection-account-checking"
                      className="text-sm text-text-secondary"
                    >
                      {t('standIn.workspace.connection_checking_account')}
                    </p>
                  )}
                <ConnectionProviderStatus
                  provider={provider}
                  disabled={disabled || loading}
                  installing={installing}
                  enabling={enabling}
                  canEnableDependencies={Boolean(api.enableConnectionDependencies)}
                  canEnablePlugin={
                    deviceId === localDeviceId &&
                    Boolean(providerPackageName(provider)) &&
                    Boolean(api.enableConnectionPlugin)
                  }
                  onInstall={() => void install(provider)}
                  onEnableDependencies={() => void enableDependencies(provider)}
                  onEnablePlugin={() => void enablePlugin(provider)}
                  onRefresh={() => model.reload()}
                />
                {state.detailResolved &&
                ['unchecked', 'ready', 'auth_required'].includes(provider.availability.status) &&
                provider.id === EMAIL_PROVIDER ? (
                  <StandInEmailConnections
                    api={api}
                    deviceId={deviceId}
                    ownerApi={api}
                    userId={scheduling?.userId}
                    ref={emailRef}
                    onDirtyChange={setEmailDirty}
                    key={deviceId}
                    role={role}
                    savedConnections={savedConfiguration?.connections}
                    local={deviceId === localDeviceId}
                    canManageAccounts={Boolean(scheduling)}
                    disabled={disabled || loading}
                    onChange={onChange}
                  />
                ) : state.detailResolved &&
                  ['unchecked', 'ready', 'auth_required'].includes(provider.availability.status) &&
                  provider.id.startsWith(GIT_CONNECTION_PREFIX) ? (
                  <StandInGitConnections
                    userId={scheduling?.userId}
                    key={`${deviceId}:${role.id}:${provider.id}`}
                    provider={provider}
                    role={role}
                    savedConnections={savedConfiguration?.connections}
                    api={api}
                    deviceId={deviceId}
                    disabled={disabled || loading}
                    onChange={onChange}
                  />
                ) : ['ready', 'auth_required'].includes(provider.availability.status) ? (
                  <StandInSourceConnections
                    key={`${deviceId}:${provider.id}`}
                    provider={provider}
                    role={role}
                    savedConnections={savedConfiguration?.connections}
                    api={api}
                    deviceId={deviceId}
                    localDeviceId={localDeviceId}
                    disabled={disabled || loading}
                    onChange={onChange}
                    onReady={model.reload}
                  />
                ) : null}
                {provider.id !== EMAIL_PROVIDER &&
                  !['ready', 'auth_required'].includes(provider.availability.status) && (
                    <UnavailableSourceConnections
                      role={role}
                      providerId={provider.id}
                      disabled={disabled || loading}
                      onChange={onChange}
                    />
                  )}
              </>
            ) : (
              <div className="space-y-3">
                {!loading && <p role="status">{t('standIn.workspace.connection_unavailable')}</p>}
                <UnavailableSourceConnections
                  role={role}
                  providerId={view}
                  disabled={disabled || loading}
                  onChange={onChange}
                />
              </div>
            )}
          </>
        ) : (
          <>
            {!hideHeading && <h3 className="font-medium">{t('standIn.workspace.connections')}</h3>}
            <StandInConnectionCatalog
              role={role}
              savedConfiguration={savedConfiguration}
              projectScopeConfigured={projectScopeConfigured}
              projects={projects}
              providers={providers}
              pendingOperations={pendingOperations}
              isRemoteDevice={Boolean(localDeviceId) && deviceId !== localDeviceId}
              managedAuthStateFor={item => readCachedManagedAuthState(api, deviceId, item)}
              loading={loading}
              disabled={disabled}
              scheduling={Boolean(scheduling)}
              onSelect={setView}
            />
          </>
        )}
        {loading && !installing && !enabling && view !== 'projects' && (
          <p role="status" className="text-sm text-text-secondary">
            {t('standIn.workspace.loading_connections')}
          </p>
        )}
        {view && !['time', 'projects'].includes(view) && !provider && !loading && !visibleError && (
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid="stand-in-provider-retry"
            onClick={() => model.reload()}
          >
            {t('standIn.workspace.connection_retry')}
          </ControlButton>
        )}
        {visibleError && view !== 'projects' && (
          <div role="alert" className="flex flex-col items-start gap-2.5">
            <p className="text-sm text-error">{visibleError}</p>
            <ControlButton
              variant="outline"
              size="sm"
              type="button"
              disabled={loading}
              data-testid="stand-in-connections-retry"
              onClick={() => {
                model.reload()
              }}
            >
              {t('standIn.workspace.connection_retry')}
            </ControlButton>
          </div>
        )}
        <ConfirmDialog
          open={pendingBackDiscard !== null}
          destructive
          title={t('standIn.personal.discard_help')}
          description={t('standIn.personal.discard_description')}
          cancelLabel={t('standIn.personal.keep_editing')}
          confirmLabel={t('standIn.personal.discard')}
          confirmDisabled={disabled}
          confirmTestId="stand-in-scope-discard"
          cancelTestId="stand-in-scope-keep-editing"
          onClose={() => setPendingBackDiscard(null)}
          onConfirm={() => {
            if (disabled) return
            const target = pendingBackDiscard
            setPendingBackDiscard(null)
            if (target === 'scope') leaveScopeWizard()
            else if (target === 'provider') leaveProviderView()
          }}
        />
      </section>
    </ConnectionScopeNavigation>
  )
}

function ConnectionProviderStatus({
  provider,
  disabled,
  installing,
  enabling,
  canEnableDependencies,
  canEnablePlugin,
  onInstall,
  onEnableDependencies,
  onEnablePlugin,
  onRefresh,
}: {
  provider: ConnectionProviderDescriptor
  disabled: boolean
  installing: boolean
  enabling: boolean
  canEnableDependencies: boolean
  canEnablePlugin: boolean
  onInstall(): void
  onEnableDependencies(): void
  onEnablePlugin(): void
  onRefresh(): void
}) {
  const { t } = useTranslation('common')
  const status = provider.availability.status
  if (['unchecked', 'ready', 'auth_required'].includes(status)) return null
  const message = provider.availability.code
    ? getStandInErrorMessage({ code: provider.availability.code })
    : t('standIn.workspace.connection_status_' + status, {
        defaultValue: t('standIn.workspace.connection_unavailable'),
      })
  return (
    <div className="flex flex-col items-start gap-2.5">
      <p className={status === 'error' ? 'text-sm text-error' : 'text-sm text-text-secondary'}>
        {message}
      </p>
      {status === 'dependency_missing' ? (
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid={`stand-in-install-dependencies-${provider.id}`}
          disabled={disabled || installing}
          onClick={onInstall}
        >
          {installing && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t(
            installing
              ? 'standIn.workspace.installing_dependencies'
              : 'standIn.workspace.install_dependencies'
          )}
        </ControlButton>
      ) : status === 'dependency_disabled' && canEnableDependencies ? (
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid={`stand-in-enable-dependencies-${provider.id}`}
          disabled={disabled || enabling}
          onClick={onEnableDependencies}
        >
          {enabling && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t(
            enabling ? 'standIn.workspace.enabling_plugin' : 'standIn.workspace.enable_dependencies'
          )}
        </ControlButton>
      ) : (status === 'plugin_disabled' || status === 'plugin_unavailable') && canEnablePlugin ? (
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid={`stand-in-enable-plugin-${provider.id}`}
          disabled={disabled || enabling}
          onClick={onEnablePlugin}
        >
          {enabling && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t(
            enabling
              ? 'standIn.workspace.enabling_plugin'
              : 'standIn.workspace.enable_connection_plugin'
          )}
        </ControlButton>
      ) : (
        <ControlButton
          variant="outline"
          size="sm"
          type="button"
          data-testid={`stand-in-refresh-provider-${provider.id}`}
          disabled={disabled}
          onClick={onRefresh}
        >
          {t('standIn.workspace.connection_retry')}
        </ControlButton>
      )}
    </div>
  )
}

function UnavailableSourceConnections({
  role,
  providerId,
  disabled,
  onChange,
}: {
  role: StandInRole
  providerId: string
  disabled: boolean
  onChange(role: StandInRole): void
}) {
  const { t } = useTranslation('common')
  const rows = (role.connections ?? []).filter(source => source.providerId === providerId)
  if (!rows.length) return null
  return (
    <section className="space-y-2">
      <h4 className="text-sm font-medium">{t('standIn.workspace.connection_scope')}</h4>
      {rows.map(source => (
        <div
          key={JSON.stringify([source.profile, source.kind, source.id])}
          className="flex items-center gap-2"
        >
          <span className="min-w-0 flex-1 break-words text-sm">
            {source.name}
            <span className="block text-text-muted">
              {source.configurationSummary ??
                t('standIn.workspace.connection_default_configuration')}
            </span>
          </span>
          <ControlButton
            variant="unstyled"
            type="button"
            disabled={disabled}
            data-testid={`stand-in-disconnect-${source.providerId}-${source.id}`}
            onClick={() =>
              onChange({
                ...role,
                connections: (role.connections ?? []).filter(row => row !== source),
              })
            }
            className="min-h-11 shrink-0 px-2 text-sm underline"
          >
            {t('standIn.workspace.remove_connection', { name: source.name })}
          </ControlButton>
        </div>
      ))}
    </section>
  )
}

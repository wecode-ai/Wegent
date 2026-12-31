import { StandInAssignmentAction } from './StandInAssignment'
import { StandInCloudConnectionPrompt } from './StandInCloudConnectionPrompt'
import { LOCAL_USER } from '@/api/local/localSession'
import {
  assistantDefinitionName,
  type PersonalAssistantAccount,
  type PersonalAssistantDefinition,
} from '@/api/personalAssistantAccount'
import { Button } from '@/components/ui/button'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import type { ScheduleOwnerAddress } from '@/features/dsh-runtime/EmbeddedAutomations'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { WorkbenchContext } from '@/features/workbench/workbenchContexts'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { useTranslation } from '@/hooks/useTranslation'
import {
  navigateTo,
  WORKSPACE_NAVIGATION_EVENT,
  type WorkspaceNavigationDetail,
} from '@/lib/navigation'
import {
  getStandInErrorMessage,
  isStandInDeviceOffline,
  requiresStandInUpgrade,
} from '@/lib/stand-in-error-message'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { findWorkbenchDevice, getWorkbenchDeviceIds } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeTaskAddress, User } from '@/types/api'
import type { CollaborationProject } from '@wegent/collaboration'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { dequal } from 'dequal'
import {
  Activity,
  createContext,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createLocalWorkspaceApi } from './localWorkspaceApi'
import { PersonalAssistantAccountSetup } from './PersonalAssistantAccountSetup'
import {
  collectPersonalAssistantDefinitionBackups,
  personalAssistantDeviceSettings,
  resolveAssistantExecutionDevice,
} from './personalAssistantDeviceSettings'
import { createPersonalStandInWorkspaceSource } from './personalStandInWorkspaceSource'
import { availableStandInDevices } from './standInDevices'
import { getStandInAccountStopIntent, localStopGeneration } from './standInLocalInstanceSource'
import { parseStandInEntry, type StandInEntryError } from './standInEntry'
import { StandInHomeSetup } from './StandInHomeSetup'
import { StandInHomeWorkspace } from './StandInHomeWorkspace'
import { StandInOverviewPage } from './StandInOverviewPage'
import { StandInGroupVisibilitySetting } from './StandInGroupVisibilitySetting'
import { StandInRoleLifecycle } from './StandInRoleLifecycle'
import { StoppedStandInRoles } from './StoppedStandInRoles'
import type { StandInStarterRequest } from './StandInWelcome'
import { StandInRouteState, StandInRouteLoading } from './StandInRouteState'
import { StandInSchedulePane } from './StandInSchedules'
import { useStandInSchedules } from './standInScheduleContext'
import type { StandInSettingsHandle } from './StandInSettingsPage'
import { useStandInEntry } from './useStandInEntry'
import { useStandInInstance } from './useStandInInstance'
import {
  useStandInRoleCatalog,
  type StandInRoleCatalog,
  type StandInRoleSource,
} from './useStandInRoleCatalog'
import { useStandInRoleDirectory } from './useStandInRoleDirectory'
import type { PersonalHomeCollaborationWork } from './WeworkPersonalHome'
import { createWeworkPlatformApi } from './weworkPlatformApi'

type PersonalStandInWorkspaceProps = {
  services: WorkbenchServices
  user: User
  devices: DeviceInfo[]
  active: boolean
  contentRoute: string
  entryRequestKey?: number
  onClose(): void
  onOpenTask?(address: RuntimeTaskAddress): Promise<void> | void
  embedded?: boolean
  homeProjects?: CollaborationProject[]
  collaborationWork?: PersonalHomeCollaborationWork
  rightWorkspaceAction?: ReactNode
}

type HostedDirectory = {
  directory: StandInRoleCatalog
  directoryIncomplete: boolean
  preferredOwner?: ScheduleOwnerAddress
}

const FallbackTarget = createContext<{
  directoryRef: Ref<HostedDirectory>
  hosted: boolean
}>({ directoryRef: null, hosted: false })

function AssistantFallback({
  children,
  preferredOwner,
  incomplete = false,
  ...source
}: StandInRoleSource & {
  children: ReactNode
  incomplete?: boolean
  preferredOwner?: ScheduleOwnerAddress
}) {
  const { directoryRef } = useContext(FallbackTarget)
  const directory = useStandInRoleCatalog(directoryRef ? source : {})
  useImperativeHandle(
    directoryRef,
    () => ({ directory, directoryIncomplete: incomplete, preferredOwner }),
    [directory, incomplete, preferredOwner]
  )
  // Keep the original lookup status and recovery actions above the schedule editor.
  if (directoryRef && incomplete)
    return <div className="max-h-[40%] shrink-0 overflow-y-auto">{children}</div>
  // Hide only setup UI. Account and device discovery must stay subscribed.
  return <Activity mode={directoryRef ? 'hidden' : 'visible'}>{children}</Activity>
}

function AssistantScheduleHost({
  active,
  userId,
  children,
}: {
  active: boolean
  userId: number
  children: ReactNode
}) {
  const personal = useStandInSchedules()?.mode === 'personal'
  const [directory, setDirectory] = useState<HostedDirectory | null>(null)
  const hosted = personal && directory !== null
  const target = useMemo(
    () => ({ directoryRef: personal ? setDirectory : null, hosted }),
    [personal, hosted]
  )
  return (
    <FallbackTarget.Provider value={target}>
      {children}
      {hosted && <StandInSchedulePane active={active} userId={userId} {...directory} showBack />}
    </FallbackTarget.Provider>
  )
}

function renderAssistantFallback(content: ReactNode, incomplete = false) {
  return <AssistantFallback incomplete={incomplete}>{content}</AssistantFallback>
}

export function PersonalStandInWorkspace(props: PersonalStandInWorkspaceProps) {
  const cloud = useContext(CloudConnectionContext)
  const workbench = useContext(WorkbenchContext)
  const key = JSON.stringify([cloud?.apiBaseUrl, props.user.id])
  const renderWorkspace = (content: ReactNode) =>
    props.embedded ? (
      content
    ) : (
      <AssistantScheduleHost key={key} active={props.active} userId={Number(props.user.id)}>
        {content}
      </AssistantScheduleHost>
    )
  if (
    cloud?.isConnected &&
    cloud.user?.id === props.user.id &&
    props.user.id !== LOCAL_USER.id &&
    props.services.personalAssistantAccountApi
  ) {
    const available = availableStandInDevices(props.devices)
    return renderWorkspace(
      <PersonalAssistantAccountSetup
        preferredDevice={(available.find(device => device.is_default) ?? available[0])?.device_id}
        initialEntry={parseStandInEntry(props.contentRoute)}
        devices={props.devices}
        deviceCatalogStatus={workbench?.cloudWorkStatus?.checks.devices ?? 'unavailable'}
        key={key}
        services={props.services}
        userId={Number(props.user.id)}
        active={props.active}
        renderSetup={props.embedded ? undefined : renderAssistantFallback}
      >
        {(account, publishAccount, readAccount) => (
          <AccountStandInWorkspace
            {...props}
            account={account}
            publishAccount={publishAccount}
            readAccount={readAccount}
          />
        )}
      </PersonalAssistantAccountSetup>
    )
  }
  const prompt = props.active ? <StandInCloudConnectionPrompt workspace={!props.embedded} /> : null
  return props.embedded ? prompt : renderWorkspace(renderAssistantFallback(prompt))
}

/** Use the account definition for navigation and keep execution state scoped to the account. */
function AccountStandInWorkspace({
  services,
  user,
  devices,
  active,
  contentRoute,
  entryRequestKey,
  onClose,
  onOpenTask,
  embedded = false,
  homeProjects = [],
  collaborationWork,
  rightWorkspaceAction,
  account,
  publishAccount,
  readAccount,
}: PersonalStandInWorkspaceProps & {
  account?: PersonalAssistantAccount
  publishAccount?: (account: PersonalAssistantAccount) => void
  readAccount?: () => PersonalAssistantAccount | undefined
}) {
  const { t, i18n } = useTranslation('common')
  const cloud = useContext(CloudConnectionContext)
  const { hosted } = useContext(FallbackTarget)
  const [reentry, setReentry] = useState(0)
  const refreshKey = (entryRequestKey ?? 0) + reentry
  useDOMEvent<CustomEvent<WorkspaceNavigationDetail>>(
    'window',
    WORKSPACE_NAVIGATION_EVENT,
    event => {
      if (event.detail?.contentRoute === contentRoute) setReentry(current => current + 1)
    },
    { enabled: !embedded && active && contentRoute === '/stand-in' }
  )
  const [workspaceSource] = useState(createPersonalStandInWorkspaceSource)
  const userId = Number(user.id)
  const backendUrl = cloud?.apiBaseUrl ?? ''
  const instance = useStandInInstance(services, userId, devices, true, active, backendUrl, {
    entryRequestKey: refreshKey,
    accountNavigationOnly: true,
    account,
    publishAccount,
    readAccount,
  })
  const { binding, busy } = instance
  const localDeviceId = instance.localDeviceId
  const ownerId = userId
  const target = binding?.target ?? undefined
  const deviceId = target?.deviceId
  const accountScope = JSON.stringify([userId, backendUrl, deviceId])
  // Keep settings services stable across device reordering and status updates.
  const assistantDeviceKey = useMemo(() => {
    const ids = new Set(devices.flatMap(getWorkbenchDeviceIds))
    if (deviceId) ids.add(deviceId)
    if (localDeviceId) ids.add(localDeviceId)
    return JSON.stringify([...ids].sort())
  }, [deviceId, localDeviceId, devices])
  const isKnownAssistantDevice = useMemo(() => {
    const known = new Set<string>(JSON.parse(assistantDeviceKey))
    return (id: string) => known.has(id)
  }, [assistantDeviceKey])
  const cloudAssistantServices = useMemo(
    () =>
      readAccount && publishAccount
        ? personalAssistantDeviceSettings(
            services,
            readAccount,
            publishAccount,
            backendUrl,
            isKnownAssistantDevice,
            deviceId
          )
        : services,
    [services, readAccount, publishAccount, backendUrl, isKnownAssistantDevice, deviceId]
  )
  const executionDevice = useMemo(() => findWorkbenchDevice(devices, deviceId), [devices, deviceId])
  const configuredDeviceOffline = executionDevice?.status === 'offline'
  const assistantServices = cloudAssistantServices
  const overview = useRef<Pick<StandInSettingsHandle, 'requestLeave'> & { closeSettings(): void }>(
    null
  )
  const connected = Boolean(cloud?.isConnected)
  const availableDevices = useMemo(
    () => (connected ? availableStandInDevices(devices) : []),
    [connected, devices]
  )
  const availableDeviceIds = useMemo(
    () => availableDevices.map(device => device.device_id),
    [availableDevices]
  )
  const authorizedDeviceIds = useMemo(() => {
    const ids = new Set(availableDeviceIds)
    if (localDeviceId) ids.add(localDeviceId)
    return ids
  }, [availableDeviceIds, localDeviceId])
  const verifiedStoppedPrimary =
    !embedded &&
    binding?.status === 'stopped' &&
    instance.stoppedProfile?.lifecycle?.status === 'stopped' &&
    instance.stoppedProfile.userId === ownerId &&
    instance.stoppedProfile.executionDeviceId === deviceId &&
    (!instance.error || instance.errorOperation === 'save_settings_failed')
  const verifyIndependentDevice = useStableEvent(async (roleDeviceId: string, roleId: string) => {
    const cloudApi = services.personalAssistantAccountApi
    const executor = services.standInApi
    const observed = readAccount?.()
    if (!cloudApi || !executor || !localDeviceId || !connected || !observed) return false
    const [latest, native] = await Promise.all([
      cloudApi.get(),
      executor.binding(localDeviceId, 'get'),
    ])
    if (!latest || !dequal(readAccount?.(), observed)) return false
    if (
      latest.revision !== observed.revision ||
      !dequal(latest.stopIntents, observed.stopIntents) ||
      !dequal(latest.stopIntentGenerations, observed.stopIntentGenerations)
    ) {
      publishAccount?.(latest)
      return false
    }
    if (latest.retiredRoleIds.includes(roleId) || !deviceId) return false
    const definition = latest.definitions.find(value => value.roleId === roleId)
    if (
      definition &&
      resolveAssistantExecutionDevice(
        definition.bot.spec?.execution_policy?.environment_id,
        deviceId,
        deviceId,
        isKnownAssistantDevice
      ) !== roleDeviceId
    )
      return false
    return (
      !getStandInAccountStopIntent(latest, roleDeviceId, devices) &&
      localStopGeneration(native, { userId: ownerId, deviceId: roleDeviceId, backendUrl }) ===
        undefined
    )
  })
  const independentScope = verifiedStoppedPrimary
    ? JSON.stringify([
        binding.version,
        account?.revision,
        account?.stopIntents,
        account?.stopIntentGenerations,
      ])
    : undefined
  const {
    entry,
    result,
    retry: retryEntry,
  } = useStandInEntry(
    contentRoute,
    verifiedStoppedPrimary ? services.standInApi : assistantServices.standInApi,
    binding?.status === 'active' || verifiedStoppedPrimary ? target : undefined,
    authorizedDeviceIds,
    active && !embedded,
    entryRequestKey,
    verifiedStoppedPrimary ? verifyIndependentDevice : undefined,
    independentScope,
    verifiedStoppedPrimary ? instance.stoppedProfile : undefined
  )
  let entryError: StandInEntryError | undefined
  if (entry.kind === 'error') entryError = entry.error
  else if (entry.kind !== 'home') {
    if (entry.userId && entry.userId !== String(ownerId)) entryError = 'forbidden'
    else if (instance.error && (!binding || binding.status === 'unavailable'))
      entryError = 'lookup_failed'
    else if (
      binding &&
      (!target ||
        (binding.status !== 'active' && binding.status !== 'stopping' && !verifiedStoppedPrimary))
    )
      entryError = 'not_found'
    else if (result?.kind === 'error') entryError = result.error
  }
  const entryLoading =
    entry.kind !== 'home' &&
    binding?.status !== 'stopping' &&
    (!binding || (entry.kind === 'identity' && result?.kind !== 'ready'))
  const verifiedRole = result?.kind === 'ready' ? result : undefined
  const independentRole =
    verifiedStoppedPrimary && verifiedRole?.deviceId !== deviceId ? verifiedRole : undefined
  const settingsRequest =
    entry.kind === 'identity' && (binding?.status !== 'stopped' || independentRole)
      ? entry.settingsRequest
      : undefined
  const scheduled = 'scheduled' in entry && entry.scheduled
  const creating = entry.kind === 'home' && Boolean(entry.create)
  // Entry sequence numbers change when returning from another view. A draft
  // instead belongs to the account, assistant and its execution device.
  const [assignment, setAssignment] = useState<{
    scope: string
    route: string
    location: { deviceId: string; roleId?: string; settingsRequestKey?: string }
  }>()
  const assigning =
    assignment?.scope === accountScope &&
    (assignment.route === contentRoute || (entry.kind === 'home' && !scheduled && !creating))
  const assignmentLocation = assigning ? assignment.location : undefined
  const changeAssignment = (open: boolean, roleId?: string, device = deviceId) =>
    setAssignment(
      open && device
        ? { scope: accountScope, route: contentRoute, location: { deviceId: device, roleId } }
        : undefined
    )
  const routeLocation = useMemo(() => {
    if (entryError || entryLoading) return undefined
    const key = JSON.stringify([contentRoute, entryRequestKey, accountScope])
    return {
      key,
      location:
        assignmentLocation ??
        (verifiedRole
          ? {
              deviceId: verifiedRole.deviceId,
              roleId: verifiedRole.profileId,
              // Rebinding the Executor changes the selection scope, not the one-shot settings link.
              settingsRequestKey: settingsRequest,
            }
          : undefined),
    }
  }, [
    assignmentLocation,
    entryError,
    entryLoading,
    contentRoute,
    entryRequestKey,
    accountScope,
    verifiedRole,
    settingsRequest,
  ])
  const [reportOpen, setReportOpen] = useState(false)
  const [pendingStarter, setPendingStarter] = useState<StandInStarterRequest>()
  // The workspace survives account updates that remount the overview on a new Executor.
  const detailsState = useState<string | null>(null)
  const [openedSettingsRequest, setOpenedSettingsRequest] = useState<string>()
  const starterHome = !embedded && !scheduled && !creating && entry.kind === 'home'
  const api = useMemo(
    () =>
      createWeworkPlatformApi(
        services.sharedWorkspaceApi,
        createLocalWorkspaceApi(
          services.projectSpaceApis?.local,
          ownerId,
          user.user_name || 'local',
          user.email ?? null,
          services.projectSpaceDetailServices?.local,
          i18n.language === 'en' ? 'en' : 'zh-CN'
        )
      ),
    [services, ownerId, user.user_name, user.email, i18n.language]
  )
  const subscribe = useCallback(
    (listener: () => void) =>
      workspaceSource.subscribe(
        {
          api,
          accountScope,
          target,
          active,
          embedded,
          entry: routeLocation,
          requestLeave: action =>
            overview.current ? overview.current.requestLeave(action) : action(),
        },
        listener
      ),
    [workspaceSource, api, accountScope, target, active, embedded, routeLocation]
  )
  const view = useSyncExternalStore(
    subscribe,
    workspaceSource.getSnapshot,
    workspaceSource.getSnapshot
  )
  const requestedRoleLocation =
    assignmentLocation ??
    (!independentRole &&
    view.entryKey === routeLocation?.key &&
    view.selectionScope === accountScope
      ? view.roleLocation
      : routeLocation?.location)
  const requestedRoleId = requestedRoleLocation?.roleId ?? '@primary'
  const selectedDefinition = useMemo(
    () => account?.definitions.find(entry => entry.roleId === requestedRoleId),
    [account?.definitions, requestedRoleId]
  )
  const roleLocation =
    !requestedRoleLocation ||
    (requestedRoleLocation.roleId && selectedDefinition) ||
    isKnownAssistantDevice(requestedRoleLocation.deviceId)
      ? requestedRoleLocation
      : undefined
  const pendingSettingsRequest =
    roleLocation?.settingsRequestKey !== openedSettingsRequest
      ? roleLocation?.settingsRequestKey
      : undefined
  const selectedDevice = independentRole
    ? independentRole.deviceId
    : roleLocation?.roleId && roleLocation.roleId !== '@primary'
      ? selectedDefinition && deviceId
        ? resolveAssistantExecutionDevice(
            selectedDefinition.bot.spec?.execution_policy?.environment_id,
            deviceId,
            deviceId,
            isKnownAssistantDevice
          )
        : roleLocation.deviceId
      : deviceId
  const sameProjectOwner = view.projectsApi === api && view.projectsScope === accountScope
  const projects = sameProjectOwner ? view.projects : []
  const projectError = sameProjectOwner ? view.error : null
  const directory = useStandInRoleDirectory(
    assistantServices.standInApi,
    ownerId,
    deviceId,
    !embedded && active && !entryError && !entryLoading && !!binding,
    localDeviceId,
    refreshKey,
    availableDeviceIds
  )
  const bindDevice = (device: string) => instance.bind({ userId, backendUrl, deviceId: device })
  const groupVisibility =
    account && readAccount && publishAccount && services.personalAssistantAccountApi
      ? { account, readAccount, publishAccount, api: services.personalAssistantAccountApi }
      : undefined
  const deviceManagement = (testId = 'stand-in-open-device-management') => (
    <Button
      variant="outline"
      size="sm"
      data-testid={testId}
      onClick={() => navigateTo('/cloud-work')}
    >
      {t('standIn.view_devices')}
    </Button>
  )
  const [noDefinitionBackups, setNoDefinitionBackups] = useState(false)
  const [deviceRecovery, setDeviceRecovery] = useState<{ pending: boolean; error?: unknown }>()
  const roleLifecycleActions = useMemo(
    () =>
      publishAccount &&
      ((definition: PersonalAssistantDefinition) => (
        <StandInRoleLifecycle
          key={definition.roleId}
          definition={definition}
          userId={ownerId}
          localDeviceId={localDeviceId}
          primaryDeviceId={deviceId}
          devices={devices}
          services={services}
          publishAccount={publishAccount}
        />
      )),
    [publishAccount, ownerId, localDeviceId, deviceId, devices, services]
  )
  const definitionBackupAction = account ? (
    <div className="flex flex-wrap items-center gap-2">
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="stand-in-download-definition-backups"
        className="min-h-11 px-2 text-sm underline md:min-h-8"
        onClick={() => {
          const backups = collectPersonalAssistantDefinitionBackups(backendUrl, userId)
          setNoDefinitionBackups(!backups.length)
          if (backups.length)
            void saveBlobToDownloads(
              new Blob([JSON.stringify(backups, null, 2)], { type: 'application/json' }),
              'assistant-definition-backups.json'
            )
        }}
      >
        {t('standIn.account.download_backups')}
      </ControlButton>
      {noDefinitionBackups && <span role="status">{t('standIn.account.no_backups')}</span>}
    </div>
  ) : undefined
  const recoverDevice = async (operation: () => Promise<unknown>) => {
    setDeviceRecovery({ pending: true })
    try {
      await operation()
      setDeviceRecovery(undefined)
      instance.reload()
      setReentry(current => current + 1)
    } catch (error) {
      setDeviceRecovery({ pending: false, error })
    }
  }
  const cause = instance.errorCause ?? deviceRecovery?.error ?? projectError?.cause
  const failure =
    instance.error ?? (cause ? getStandInErrorMessage(cause, 'load_projects_failed') : null)
  const upgradeRequired = requiresStandInUpgrade(cause)
  const retryFailure = () => {
    if (instance.error) instance.reload()
    else if (deviceRecovery?.error) {
      setDeviceRecovery(undefined)
      instance.reload()
    } else if (projectError) workspaceSource.reloadProjects()
  }
  const returnToAssistant = () => navigateTo('/stand-in')
  const recoveryContent =
    binding?.status === 'stopped' && !independentRole && target ? (
      <section className="space-y-4 p-5" data-testid="stand-in-instance-stopped">
        <h2 className="text-heading-sm font-medium">{t('standIn.instance.stopped')}</h2>
        {deviceManagement()}
        {verifiedStoppedPrimary && (
          <StoppedStandInRoles
            key={accountScope}
            services={assistantServices}
            userId={ownerId}
            deviceId={target.deviceId}
            active={active}
          />
        )}
      </section>
    ) : binding?.status === 'stopping' ? (
      <section className="space-y-4 p-5" data-testid="stand-in-instance-stopping">
        <p role="status" className="text-sm">
          {t(busy ? 'standIn.instance.stopping' : 'standIn.instance.stop_pending')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {target && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-8"
              data-testid="stand-in-instance-retry-stop"
              disabled={busy || configuredDeviceOffline}
              onClick={() => void instance.stop(target, binding.version)}
            >
              {t('standIn.instance.retry_stop')}
            </Button>
          )}
          {deviceManagement()}
        </div>
      </section>
    ) : undefined
  const needsDevice = binding?.status === 'unavailable' || binding?.status === 'activating'
  const blocked = !entryLoading && target && needsDevice
  const offlineError = !!failure && isStandInDeviceOffline(cause)
  const offline = offlineError || (configuredDeviceOffline && (!embedded || blocked))
  const showState = !entryError && (failure || blocked || offline)
  const deviceAction = blocked
    ? deviceManagement()
    : upgradeRequired
      ? deviceManagement('stand-in-view-devices')
      : offline && !recoveryContent
        ? deviceManagement('stand-in-open-offline-device-status')
        : null
  const showOfflineMessage = offline && (!failure || offlineError)
  const title = showOfflineMessage
    ? executionDevice?.name
      ? t('standIn.instance.named_offline', { name: executionDevice.name })
      : t('standIn.instance.offline')
    : failure
      ? t('standIn.entry.loadTitle')
      : t(
          binding?.status === 'activating'
            ? 'standIn.instance.activating'
            : 'standIn.device_unavailable'
        )
  const description = showOfflineMessage ? t('standIn.instance.reconnect') : failure
  const roleSource =
    !entryError && !entryLoading && target
      ? {
          account,
          primaryDeviceId: deviceId,
          roleLocations: directory?.roles,
          isKnownAssistantDevice,
        }
      : undefined
  const overviewAvailable = roleSource && !needsDevice && api
  const preferredDevice =
    hosted &&
    overviewAvailable &&
    target?.userId === ownerId &&
    (binding?.status === 'active' || independentRole) &&
    !assigning &&
    !selectedDefinition?.stopped &&
    !selectedDefinition?.startPending &&
    !selectedDefinition?.stopPending
      ? selectedDevice
      : undefined
  const preferredRole = roleLocation?.roleId ?? '@primary'
  const preferredOwner = useMemo(
    () =>
      preferredDevice
        ? { userId: ownerId, deviceId: preferredDevice, roleId: preferredRole }
        : undefined,
    [ownerId, preferredDevice, preferredRole]
  )
  const workspace = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="personal-stand-in-workspace">
      {active && !embedded && blocked && !entryError && (
        <StandInAssignmentAction
          onAssign={() => {
            changeAssignment(true)
            if (failure && !busy) retryFailure()
          }}
        />
      )}
      {showState && (
        <StandInRouteState
          testId={blocked ? 'stand-in-instance-recovery' : undefined}
          inline={Boolean(binding) && !blocked}
          role={failure || offline ? 'alert' : 'status'}
          title={blocked && assigning ? t('standIn.assignment.unavailable') : title}
          description={description}
          retryTestId="stand-in-project-catalog-retry"
          retryDisabled={
            instance.error ? busy : projectError ? view.loadingProjects : deviceRecovery?.pending
          }
          onRetry={failure ? retryFailure : undefined}
          actions={deviceAction}
        >
          {(blocked || offline) && (
            <CollapsibleRoot
              key={offline ? 'offline' : 'available'}
              className="mt-3 text-sm text-text-secondary"
              defaultOpen={!offline}
            >
              <CollapsibleTrigger data-testid="stand-in-device-switch-help">
                {t('standIn.instance.switch_help')}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <p className="mt-1 leading-relaxed">
                  {t('standIn.workspace.execution_device_help')}
                </p>
              </CollapsiblePanel>
            </CollapsibleRoot>
          )}
          {blocked && !embedded && binding?.status === 'unavailable' && groupVisibility && (
            <div className="mt-6 border-t border-border">
              <StandInGroupVisibilitySetting source={groupVisibility} />
            </div>
          )}
        </StandInRouteState>
      )}
      {entryError ? (
        <StandInRouteState
          title={t('standIn.entry.linkTitle')}
          description={
            entryError === 'lookup_failed' &&
            (failure || (result?.kind === 'error' && result.cause))
              ? (failure ??
                getStandInErrorMessage(
                  result?.kind === 'error' ? result.cause : undefined,
                  'load_settings_failed'
                ))
              : t(`standIn.entry.errors.${entryError}`)
          }
          onReturn={returnToAssistant}
          onRetry={
            entryError === 'lookup_failed'
              ? () => {
                  instance.reload()
                  void retryEntry?.()
                }
              : undefined
          }
        />
      ) : entryLoading ? (
        <StandInRouteLoading />
      ) : !binding ? (
        !failure && <StandInRouteLoading />
      ) : !target ? (
        <section className="space-y-3 p-5">
          <p>{t('standIn.account.choose_execution_device')}</p>
          {[...new Set([localDeviceId, ...availableDeviceIds].filter(Boolean))].map(device => (
            <Button
              key={device}
              variant="outline"
              disabled={deviceRecovery?.pending}
              data-testid={'stand-in-choose-device-' + device}
              onClick={() => void recoverDevice(() => bindDevice(device))}
            >
              {findWorkbenchDevice(devices, device)?.name ?? t('standIn.account_local_profile')}
            </Button>
          ))}
        </section>
      ) : needsDevice ? null : embedded && recoveryContent ? (
        recoveryContent
      ) : embedded ? (
        <StandInHomeSetup
          api={assistantServices.standInApi}
          userId={ownerId}
          deviceId={target.deviceId}
          active={active}
        >
          {settings => (
            <StandInHomeWorkspace
              key={`${ownerId}:${target.deviceId}`}
              services={assistantServices}
              userId={ownerId}
              deviceId={target.deviceId}
              localDeviceId={localDeviceId}
              active={active}
              onOpenTask={onOpenTask}
              settings={settings}
              account={account}
              roleLifecycleActions={roleLifecycleActions}
              isKnownAssistantDevice={isKnownAssistantDevice}
              projects={homeProjects}
              collaborationWork={collaborationWork}
            />
          )}
        </StandInHomeSetup>
      ) : api ? (
        <StandInOverviewPage
          key={JSON.stringify([ownerId, selectedDevice, contentRoute])}
          detailsState={detailsState}
          ref={overview}
          rightWorkspaceAction={rightWorkspaceAction}
          stoppedContent={recoveryContent}
          linkedRole={independentRole?.profileId}
          directoryErrorForDevice={directory?.errorForDevice}
          primarySettingsActions={definitionBackupAction}
          groupVisibility={groupVisibility}
          roleLifecycleActions={roleLifecycleActions}
          {...roleSource}
          onBindDevice={
            account && publishAccount && services.personalAssistantAccountApi
              ? async (roleId, device) => {
                  if (roleId === '@primary') return bindDevice(device)
                  const currentAccount = readAccount?.() ?? account
                  const definitions = currentAccount.definitions.map(entry => ({
                    roleId: entry.roleId,
                    name: assistantDefinitionName(entry) ?? '',
                    prompt: entry.ghost.spec.systemPrompt,
                    executionDeviceId:
                      entry.roleId === roleId
                        ? device
                        : entry.bot.spec?.execution_policy?.environment_id,
                  }))
                  const cloudApi = services.personalAssistantAccountApi!
                  try {
                    publishAccount(
                      await cloudApi.updateDefinitions(currentAccount.revision, definitions)
                    )
                  } catch (cause) {
                    const latest = await cloudApi.get().catch(() => null)
                    if (latest) {
                      publishAccount(latest)
                      if (
                        latest.definitions.find(entry => entry.roleId === roleId)?.bot.spec
                          ?.execution_policy?.environment_id === device
                      )
                        return
                    }
                    throw cause
                  }
                }
              : undefined
          }
          onSelectAssistantDevice={independentRole ? undefined : bindDevice}
          initialProfileId={pendingSettingsRequest ? roleLocation?.roleId : undefined}
          initialSelectedRoleId={roleLocation?.roleId}
          assigning={assigning}
          onAssignChange={changeAssignment}
          reportOpen={reportOpen}
          onReportChange={setReportOpen}
          starterHome={starterHome}
          pendingStarter={pendingStarter}
          onStarterRequestChange={setPendingStarter}
          initialDeviceId={selectedDevice}
          localDeviceId={localDeviceId}
          entryRequestKey={entryRequestKey}
          entryRoute={contentRoute}
          settingsRequestKey={pendingSettingsRequest}
          onSettingsRequestOpened={setOpenedSettingsRequest}
          initialWorkView={scheduled ? 'scheduled' : creating ? 'create' : 'work'}
          onSelectLocation={
            independentRole
              ? (device, role, openSettings) => {
                  if (!role || role === '@primary') returnToAssistant()
                  else {
                    const params = new URLSearchParams({ deviceId: device, profileId: role })
                    if (openSettings) params.set('settingsRequest', crypto.randomUUID())
                    navigateTo('/stand-in?' + params.toString())
                  }
                }
              : workspaceSource.selectLocation
          }
          api={api}
          projects={projects}
          projectDirectory={{
            loading: view.loadingProjects,
            error: Boolean(projectError),
            refresh: workspaceSource.reloadProjects,
          }}
          services={assistantServices}
          devices={devices}
          userId={ownerId}
          active={active}
          onCancel={onClose}
          onOpenTask={onOpenTask}
        />
      ) : (
        <p role="alert" className="p-5 text-sm">
          {t('standIn.errors.backend_connection_unavailable')}
        </p>
      )}
    </div>
  )
  if (embedded) return workspace
  // Keep the same schedule page until the user leaves, even as devices recover.
  if (!overviewAvailable || hosted)
    return (
      <AssistantFallback
        {...roleSource}
        preferredOwner={preferredOwner}
        incomplete={Boolean(entryError || entryLoading || !binding)}
      >
        {!overviewAvailable && workspace}
      </AssistantFallback>
    )
  return workspace
}

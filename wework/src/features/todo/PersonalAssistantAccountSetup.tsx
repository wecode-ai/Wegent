import { ApiError } from '@/api/http'
import { LOCAL_USER } from '@/api/local/localSession'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import type { PersonalStandInSettings } from '@/api/personalStandIn'
import type { StandInExecutorApi } from '@/api/standIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { TransientNotice } from '@/components/common/TransientNotice'
import { StandInRouteState } from './StandInRouteState'
import { Button } from '@/components/ui/button'
import { invalidatesExperienceRead } from '@/lib/invalidatesExperienceRead'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import type { CloudWorkCheckStatus } from '@/types/workbench'
import { findWorkbenchDevice, isLocalWorkbenchDeviceAlias } from '@/lib/workbench-device'
import {
  getStandInErrorMessage,
  isStandInDeviceUnreachable,
  reportStandInError,
} from '@/lib/stand-in-error-message'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  hasSavedStandIn,
  isLocalDesktopDeviceId,
  normalizeStandInBindingTarget,
} from './standInInstanceSource'
import { resolveStandInEntry, type StandInEntry } from './standInEntry'
import { availableStandInDevices } from './standInDevices'

interface SetupObservation {
  active: boolean
  preferredDevice?: string
  initialEntry?: StandInEntry
  devices: DeviceInfo[]
  deviceCatalogStatus: CloudWorkCheckStatus
}

interface SetupData {
  account: PersonalAssistantAccount | null
  local?: PersonalStandInSettings
  waitingForCatalog?: boolean
  recoveryDevice?: string
  unavailableDevice?: string
}

const waitForCatalog: SetupData = { account: null, waitingForCatalog: true }
const catalogPending = (status: CloudWorkCheckStatus) => status === 'idle' || status === 'syncing'
const explicitPrimaryEntry = (entry: StandInEntry | undefined) =>
  entry?.kind === 'identity' && entry.profileId === '@primary' && entry.deviceId
    ? { ...entry, deviceId: entry.deviceId }
    : undefined

async function verifyInitialEntryDevice(
  api: StandInExecutorApi,
  observation: SetupObservation,
  localDeviceId: string,
  userId: number,
  signal?: AbortSignal,
  localProfile?: PersonalStandInSettings
): Promise<string | null | undefined> {
  const explicit = explicitPrimaryEntry(observation.initialEntry)
  if (!explicit) return undefined
  if (explicit.userId && explicit.userId !== String(userId))
    throw Object.assign(new Error(), { code: 'permission_denied' })
  const requested = explicit.deviceId
  if (requested === localDeviceId && localProfile) {
    if (localProfile.userId !== userId || localProfile.executionDeviceId !== requested)
      throw Object.assign(new Error(), { code: 'permission_denied' })
    return requested
  }
  if (requested !== localDeviceId) {
    if (observation.deviceCatalogStatus === 'unavailable')
      throw Object.assign(new Error(), { code: 'cloud_unavailable' })
    if (
      !availableStandInDevices(observation.devices).some(device => device.device_id === requested)
    ) {
      if (catalogPending(observation.deviceCatalogStatus)) return null
      throw Object.assign(new Error(), { code: 'executor_unavailable' })
    }
  }
  const result = await resolveStandInEntry(
    api,
    explicit,
    { userId, deviceId: requested },
    new Set([requested]),
    { unbound: true }
  )
  signal?.throwIfAborted()
  if (result.kind !== 'ready')
    throw Object.assign(new Error(), {
      code: result.error === 'forbidden' ? 'permission_denied' : 'executor_unavailable',
    })
  return result.deviceId
}

async function loadSetup(
  services: WorkbenchServices,
  userId: number,
  name: string,
  signal: AbortSignal,
  readObservation: () => SetupObservation
): Promise<SetupData> {
  if (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true')
    performance.mark('wework:assistant-account-load')
  const cloud = services.personalAssistantAccountApi!
  const account = await cloud.get(signal).catch((cause: unknown) => {
    signal.throwIfAborted()
    reportStandInError('load_cloud_assistant', cause)
    if (cause instanceof ApiError && cause.status === 404)
      throw new Error('cloud_assistant_api_unavailable', { cause })
    throw cause
  })
  if (account) return { account, local: undefined }
  signal.throwIfAborted()
  const initial = readObservation()
  if (!initial.active) return { account: null }
  const requestedEntry = explicitPrimaryEntry(initial.initialEntry)
  if (requestedEntry?.userId && requestedEntry.userId !== String(userId))
    throw Object.assign(new Error(), { code: 'permission_denied' })
  const api = services.standInApi
  if (!services.getLocalRuntimeSidebarIdentity || !api) {
    if (requestedEntry) throw Object.assign(new Error(), { code: 'executor_unavailable' })
    return { account: await cloud.initialize(name), local: undefined }
  }
  const device = await services.getLocalRuntimeSidebarIdentity()
  if (!device) throw new Error('Executor identity is unavailable')
  const [owned, local] = await Promise.all([
    api.personalGet(userId, device.deviceId),
    api.personalGet(LOCAL_USER.id, device.deviceId),
  ])
  signal.throwIfAborted()
  const legacy = hasSavedStandIn(owned) ? owned : hasSavedStandIn(local) ? local : undefined
  if (legacy) {
    const legacyOwner = legacy === owned ? userId : LOCAL_USER.id
    if (legacy.userId !== legacyOwner || legacy.executionDeviceId !== device.deviceId)
      throw Object.assign(new Error(), { code: 'permission_denied' })
    return { account: null, local: legacy }
  }

  const binding = await api.binding(device.deviceId)
  const observed = readObservation()
  const savedTarget = binding.target
  if (
    savedTarget?.userId === userId &&
    savedTarget.deviceId !== device.deviceId &&
    isLocalDesktopDeviceId(savedTarget.deviceId) &&
    !isLocalWorkbenchDeviceAlias(savedTarget.deviceId) &&
    !findWorkbenchDevice(observed.devices, savedTarget.deviceId)
  ) {
    // Distinguishing a registered peer from a legacy desktop alias requires a catalog result.
    if (catalogPending(observed.deviceCatalogStatus)) return waitForCatalog
    if (observed.deviceCatalogStatus === 'unavailable')
      throw Object.assign(new Error(), { code: 'cloud_unavailable' })
  }
  const target = binding.target
    ? normalizeStandInBindingTarget(binding.target, device.deviceId, observed.devices)
    : null
  signal.throwIfAborted()
  if (target?.userId === userId && target.deviceId !== device.deviceId) {
    let profile
    try {
      profile = await api.personalGet(target.userId, target.deviceId)
    } catch (cause) {
      signal.throwIfAborted()
      if (!isStandInDeviceUnreachable(cause)) throw cause
      return {
        account: null,
        recoveryDevice: device.deviceId,
        unavailableDevice: target.deviceId,
      }
    }
    signal.throwIfAborted()
    if (profile.userId !== target.userId || profile.executionDeviceId !== target.deviceId)
      throw Object.assign(new Error(), { code: 'permission_denied' })
    if (hasSavedStandIn(profile)) return { account: null, local: profile }
  }

  const entryDevice = await verifyInitialEntryDevice(
    api,
    readObservation(),
    device.deviceId,
    userId,
    signal,
    owned
  )
  signal.throwIfAborted()
  if (entryDevice === null) return waitForCatalog
  const current = readObservation()
  if (!current.active) return { account: null }
  const initialDevice = entryDevice ?? current.preferredDevice ?? device.deviceId
  return {
    account: await cloud.initialize(name, undefined, initialDevice),
    local: undefined,
  }
}

export function PersonalAssistantAccountSetup({
  services,
  userId,
  active,
  preferredDevice,
  initialEntry,
  devices = [],
  deviceCatalogStatus = 'unavailable',
  renderSetup,
  children,
}: {
  services: WorkbenchServices
  userId: number
  active: boolean
  preferredDevice?: string
  initialEntry?: StandInEntry
  devices?: DeviceInfo[]
  deviceCatalogStatus?: CloudWorkCheckStatus
  renderSetup?(content: ReactNode, incomplete: boolean): ReactNode
  children(
    account: PersonalAssistantAccount | undefined,
    publish: (account: PersonalAssistantAccount) => void,
    readAccount: () => PersonalAssistantAccount | undefined,
    reloadAccount?: () => void
  ): ReactNode
}) {
  const { t } = useTranslation('common')
  const name = t('standIn.personal.default_role')
  const readObservation = useStableEvent(() => ({
    active,
    preferredDevice,
    initialEntry,
    devices,
    deviceCatalogStatus,
  }))
  const load = useStableEvent(
    (signal: AbortSignal) => loadSetup(services, userId, name, signal, readObservation),
    services.personalAssistantAccountApi
  )
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([userId]), load, {
        refreshOnSubscribe: true,
      }),
    [userId, load]
  )
  const entry = explicitPrimaryEntry(initialEntry)
  const pendingCatalog = catalogPending(deviceCatalogStatus)
  const waiting = resource.getSnapshot().data?.waitingForCatalog
  const [observedCatalog, setObservedCatalog] = useState<typeof resource>()
  // Once a legacy binding has waited for the catalog, retain that observation key
  // after its profile arrives so the successful read does not trigger another load.
  const observeLegacyCatalog =
    observedCatalog === resource || (!entry && waiting && !pendingCatalog)
  if (observeLegacyCatalog && observedCatalog !== resource) setObservedCatalog(resource)
  const entryAvailable =
    entry && availableStandInDevices(devices).some(device => device.device_id === entry.deviceId)
  const catalogState =
    entryAvailable && deviceCatalogStatus !== 'unavailable'
      ? 'candidate'
      : pendingCatalog
        ? 'pending'
        : deviceCatalogStatus
  const catalogVersion =
    entry || observeLegacyCatalog
      ? JSON.stringify([entry?.userId, entry?.deviceId, catalogState])
      : ''
  const subscribe = useCallback(
    (listener: () => void) =>
      readObservation().active
        ? resource.subscribe(listener, catalogVersion)
        : subscribeIdleResource(),
    [resource, catalogVersion, readObservation]
  )
  // Keep the current read through a brief hide, but never start setup for an inactive view.
  const snapshot = useSyncExternalStore(
    active || resource.getSnapshot().status === 'loading' ? subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const [confirmation, setConfirmation] = useState(true)
  const [pending, setPending] = useState(false)
  const [migrationNotice, setMigrationNotice] = useState(false)
  const clearMigrationNotice = useCallback(() => setMigrationNotice(false), [])
  const [error, setError] = useState<unknown>()
  const inFlight = useRef(false)
  const publish = useCallback(
    (account: PersonalAssistantAccount) => {
      if (!invalidatesExperienceRead(resource.getSnapshot().error))
        resource.update(() => ({ account, local: undefined }))
    },
    [resource]
  )
  const readAccount = useCallback(() => {
    const current = resource.getSnapshot()
    return invalidatesExperienceRead(current.error)
      ? undefined
      : (current.data?.account ?? undefined)
  }, [resource])
  const reloadAccount = useCallback(() => {
    void resource.reload()
  }, [resource])
  const data = snapshot.data
  const failure = snapshot.error ?? error
  const retry = failure ? (
    <StandInRouteState
      inline={Boolean(data?.account && !invalidatesExperienceRead(snapshot.error))}
      title={t('standIn.account.load_failed_title')}
      description={getStandInErrorMessage(failure, 'load_cloud_assistant_failed')}
      retryTestId="personal-assistant-account-retry"
      onRetry={() => {
        setError(undefined)
        reloadAccount()
      }}
    />
  ) : null
  if (data?.account && !invalidatesExperienceRead(snapshot.error)) {
    return (
      <>
        {retry && <section data-testid="personal-assistant-account-refresh-error">{retry}</section>}
        {children(data.account, publish, readAccount, reloadAccount)}
        <TransientNotice
          message={migrationNotice ? t('standIn.account.migration_complete') : null}
          onClear={clearMigrationNotice}
          tone="success"
          visible={active}
        />
      </>
    )
  }

  const initialize = async () => {
    if ((!data?.local && !data?.recoveryDevice) || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(undefined)
    try {
      const source = data.local
      const api = services.standInApi!
      const local = source
        ? await api.personalGet(source.userId, source.executionDeviceId)
        : undefined
      if (
        source &&
        (local?.userId !== source.userId || local.executionDeviceId !== source.executionDeviceId)
      )
        throw Object.assign(new Error(), { code: 'permission_denied' })
      const cloud = services.personalAssistantAccountApi!
      let account
      if (data.recoveryDevice) {
        const observation = readObservation()
        const entryDevice = await verifyInitialEntryDevice(
          api,
          observation,
          data.recoveryDevice,
          userId
        )
        if (entryDevice === null) throw Object.assign(new Error(), { code: 'executor_unavailable' })
        const preferred = observation.preferredDevice
        account = await cloud.initialize(
          name,
          undefined,
          entryDevice ??
            (preferred && preferred !== data.unavailableDevice ? preferred : data.recoveryDevice)
        )
      } else {
        account = await cloud.initialize(name, local)
      }
      setMigrationNotice(Boolean(local))
      publish(account)
    } catch (cause) {
      setError(cause)
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  const showingImport = Boolean(data?.local && !data.recoveryDevice && !failure)
  const setup = (
    <>
      <section
        className={
          showingImport
            ? 'flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-8'
            : failure
              ? 'flex min-h-0 flex-1'
              : 'space-y-3 p-5'
        }
        data-testid="personal-assistant-account-setup"
      >
        {failure ? (
          retry
        ) : data?.recoveryDevice ? (
          <>
            <p role="status">{t('standIn.account.legacy_device_unavailable')}</p>
            <Button
              size="sm"
              data-testid="personal-assistant-recover-unreachable-device"
              disabled={pending}
              onClick={() => void initialize()}
            >
              {t('standIn.account.initialize_replacement')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              data-testid="personal-assistant-retry-legacy-device"
              disabled={pending}
              onClick={reloadAccount}
            >
              {t('standIn.reload')}
            </Button>
          </>
        ) : data?.local ? (
          <div className="m-auto flex w-full max-w-md flex-col items-center gap-3 text-center">
            <h2 className="heading-lg text-balance">{t('standIn.account.import_title')}</h2>
            <p className="text-pretty text-sm text-text-secondary">
              {t('standIn.account.local_profile')}
            </p>
            <Button
              className="mt-2 min-h-11 md:min-h-8"
              data-testid="personal-assistant-account-initialize"
              disabled={pending}
              onClick={() => setConfirmation(true)}
            >
              {t('standIn.account.migrate')}
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm">
            {t('standIn.loading')}
          </p>
        )}
        <ConfirmDialog
          open={active && !!data?.local && confirmation && !failure}
          title={t('standIn.account.migrate')}
          description={t('standIn.account.migrate_description')}
          cancelLabel={t('standIn.account.later')}
          confirmLabel={t('standIn.account.migrate')}
          confirmTestId="personal-assistant-account-migrate-confirm"
          cancelTestId="personal-assistant-account-migrate-cancel"
          pending={pending}
          onClose={() => {
            setConfirmation(false)
          }}
          onConfirm={() => void initialize()}
        />
      </section>
    </>
  )
  const incomplete = Boolean(failure || (!data?.local && !data?.recoveryDevice))
  return renderSetup ? renderSetup(setup, incomplete) : setup
}

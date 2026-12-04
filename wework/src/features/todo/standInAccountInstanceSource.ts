import {
  assistantDefinitionName,
  type PersonalAssistantAccount,
  type PersonalAssistantStopIntent,
} from '@/api/personalAssistantAccount'
import { ApiError } from '@/api/http'
import type { PersonalStandInSettings } from '@/api/personalStandIn'
import type {
  StandInBindingTarget,
  StandInExecutorApi,
  StandInInstanceBinding,
} from '@/api/standIn'
import { LOCAL_USER } from '@/api/local/localSession'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { isCloudDevice, isRemoteDevice, isRemoteTaskDevice } from '@/lib/device-capabilities'
import {
  findWorkbenchDevice,
  getWorkbenchDeviceIds,
  isLocalWorkbenchDeviceAlias,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import {
  migrateStandIn,
  StandInMigrationError,
  StandInMigrationSourceUnavailable,
} from './migrateStandIn'
import { isStandInDeviceUnreachable, requiresStandInUpgrade } from '@/lib/stand-in-error-message'
import { resolveStandInEntry, type StandInEntry } from './standInEntry'
import {
  activateStandInBinding,
  cancelStandInActivation,
  completeStandInActivation,
  getStandInAccountStopIntent,
  hasSavedStandIn,
  localStopGeneration,
  sameTarget,
  type InstanceSnapshot,
  type InstanceObservation,
} from './standInLocalInstanceSource'
import { availableStandInDevices } from './standInDevices'

const accountAccessDeniedOrMissing = (cause: unknown) =>
  cause instanceof ApiError && [401, 403, 404].includes(cause.status)
const readinessAccountCheckIntervalMs = 30_000

export const isLocalDesktopDeviceId = (deviceId: string) =>
  isLocalWorkbenchDeviceAlias(deviceId) || deviceId.trim().startsWith('electron-')

export const normalizeStandInBindingTarget = (
  target: StandInBindingTarget,
  localDeviceId: string,
  devices: DeviceInfo[] = []
): StandInBindingTarget =>
  !localDeviceId ||
  target.deviceId === localDeviceId ||
  (target.userId !== LOCAL_USER.id &&
    (!isLocalDesktopDeviceId(target.deviceId) ||
      Boolean(findWorkbenchDevice(devices, target.deviceId))))
    ? target
    : { ...target, deviceId: localDeviceId }

export function resolveReachableStandInDevice(
  candidate: string | undefined,
  localDeviceId: string,
  devices: DeviceInfo[]
): string | undefined {
  const trimmed = candidate?.trim()
  if (!trimmed) return undefined
  if (localDeviceId && (trimmed === localDeviceId || isLocalWorkbenchDeviceAlias(trimmed))) {
    return localDeviceId
  }
  const matched = findWorkbenchDevice(devices, trimmed)
  if (!matched) {
    return !isLocalDesktopDeviceId(trimmed) ? trimmed : undefined
  }
  if (matched.device_type === 'local') return localDeviceId || matched.device_id
  if (isCloudDevice(matched) || isRemoteDevice(matched) || isRemoteTaskDevice(matched)) {
    return matched.device_id
  }
  return undefined
}

export function configuredPrimaryStandInDevice(
  account: PersonalAssistantAccount | undefined
): string | undefined {
  return account?.definitions
    .find(entry => entry.roleId === '@primary')
    ?.bot.spec?.execution_policy?.environment_id?.trim()
}

function preferredStandInDevice(connected: boolean, devices: DeviceInfo[]): string | undefined {
  if (!connected) return undefined
  const available = availableStandInDevices(devices)
  return (available.find(device => device.is_default) ?? available[0])?.device_id
}

export async function resolvePrimaryStandInDevice({
  api,
  account,
  userId,
  localDeviceId,
  devices,
  connected,
  initialDeviceId,
}: {
  api: StandInExecutorApi
  account?: PersonalAssistantAccount
  userId: number
  localDeviceId: string
  devices: DeviceInfo[]
  connected: boolean
  initialDeviceId?: string
}): Promise<string> {
  const configured = configuredPrimaryStandInDevice(account)
  const reachable = resolveReachableStandInDevice(configured, localDeviceId, devices)
  if (reachable) return reachable
  const routeDevice = resolveReachableStandInDevice(initialDeviceId, localDeviceId, devices)
  if (routeDevice) return routeDevice
  const owned = await api.personalGet(userId, localDeviceId, { deviceSettingsOnly: true })
  if (hasSavedStandIn(owned)) return localDeviceId
  return preferredStandInDevice(connected, devices) ?? localDeviceId
}

/** Resolve the account's primary execution device and manage per-device stand-in lifecycle. */
export function createAccountStandInInstanceSource({
  services,
  api,
  userId,
  backendUrl,
  initialDeviceId,
  requireSetupConfirmation = true,
  accountNavigationOnly = false,
}: {
  services: WorkbenchServices
  api: StandInExecutorApi | undefined
  userId: number
  backendUrl: string
  initialDeviceId?: string
  requireSetupConfirmation?: boolean
  accountNavigationOnly?: boolean
}) {
  let snapshot: InstanceSnapshot = { localDeviceId: '', busy: false, error: null }
  const listeners = new Set<() => void>()
  let observation: InstanceObservation | undefined
  let pinnedSelection: { userId: number; scope: string; deviceId: string } | undefined
  let verifiedProfile:
    | { target: StandInBindingTarget; profile: PersonalStandInSettings }
    | undefined
  let version = 0
  let readRevision = 0
  let activation = 0
  let lifetime = 0
  let refreshAfterMutation = false
  let setupSelection:
    | { target: StandInBindingTarget; configuredDevice?: string; entry?: StandInEntry }
    | undefined
  let activating:
    | { version: number; target: StandInBindingTarget; result: Promise<StandInInstanceBinding> }
    | undefined
  let abandonedActivation: { deviceId: string; binding: StandInInstanceBinding } | undefined
  let pendingSetup: Promise<void> | undefined
  let readinessRefresh: ReturnType<typeof setTimeout> | undefined
  let readinessError: NonNullable<InstanceSnapshot['error']> | undefined
  let readinessAccountError: NonNullable<InstanceSnapshot['error']> | undefined
  let nextReadinessAccountCheck = 0
  let activeRead: number | undefined
  const scheduleReadinessRefresh = () => {
    clearTimeout(readinessRefresh)
    readinessRefresh = undefined
    if (
      listeners.size &&
      observation?.active &&
      activeRead === undefined &&
      !snapshot.busy &&
      snapshot.binding?.status === 'active' &&
      (snapshot.initializingSources?.length || readinessAccountError)
    ) {
      const remoteAccountUnavailable =
        readinessAccountError && snapshot.binding.target?.deviceId !== snapshot.localDeviceId
      const delay =
        snapshot.initializingSources?.length && !remoteAccountUnavailable
          ? 5_000
          : Math.max(0, nextReadinessAccountCheck - Date.now())
      readinessRefresh = setTimeout(() => void refreshReadiness(), delay)
    }
  }
  const publish = (patch: Partial<InstanceSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    scheduleReadinessRefresh()
    for (const listener of listeners) listener()
  }
  const publishBinding = (binding: StandInInstanceBinding) =>
    publish({
      binding,
      initializingSources:
        binding.status === 'active' && binding.target
          ? profileFor(binding.target)?.initializingSources
          : undefined,
      ...(binding.status !== 'unbound' ? { setupTarget: undefined, entryFailure: undefined } : {}),
      ...(binding.status !== 'stopped' || !sameTarget(snapshot.binding?.target, binding.target)
        ? { stoppedProfile: undefined }
        : {}),
    })
  const invalidateAccountBinding = (
    cause: unknown,
    fallback: NonNullable<InstanceSnapshot['error']>['fallback']
  ) => {
    pinnedSelection = undefined
    verifiedProfile = undefined
    setupSelection = undefined
    publish({
      binding: undefined,
      stoppedProfile: undefined,
      setupTarget: undefined,
      entryFailure: undefined,
      error: { cause, fallback },
    })
  }
  const retireAbandonedActivation = async (
    localDeviceId: string,
    binding: StandInInstanceBinding
  ) => {
    const abandoned = abandonedActivation
    if (abandoned?.deviceId !== localDeviceId) return binding
    if (
      binding.status === 'activating' &&
      binding.version === abandoned.binding.version &&
      sameTarget(binding.target, abandoned.binding.target)
    ) {
      binding = await cancelStandInActivation(api!, localDeviceId, binding)
    }
    if (abandonedActivation === abandoned) abandonedActivation = undefined
    return binding
  }
  const selectionScope = (
    configured: string | undefined,
    localDeviceId: string,
    devices: DeviceInfo[],
    connected: boolean
  ) => {
    const reachable = resolveReachableStandInDevice(configured, localDeviceId, devices)
    return JSON.stringify([
      userId,
      configured ?? '',
      localDeviceId,
      reachable ?? '',
      reachable ? '' : (preferredStandInDevice(connected, devices) ?? ''),
    ])
  }
  const profileFor = (target: StandInBindingTarget) =>
    verifiedProfile && sameTarget(verifiedProfile.target, target)
      ? verifiedProfile.profile
      : undefined
  const verifiedStatus = (target: StandInBindingTarget): StandInInstanceBinding['status'] => {
    const profile = profileFor(target)
    return profile ? (profile.lifecycle?.status ?? 'active') : 'unavailable'
  }
  const publishReadFailure = (
    target: StandInBindingTarget,
    pendingStop: boolean,
    cause: unknown
  ) => {
    const status = pendingStop ? 'stopping' : verifiedStatus(target)
    // An unchanged offline observation must not invalidate a Stop confirmation.
    if (snapshot.binding?.status !== status || !sameTarget(snapshot.binding.target, target)) {
      publishBinding({ version: ++version, status, target })
    }
    const error = { cause, fallback: 'load_settings_failed' as const }
    publish({
      ...(status === 'stopped' ? { stoppedProfile: profileFor(target) } : {}),
      error,
    })
    return error
  }
  const observed = (revision: number, deviceId?: string) =>
    listeners.size > 0 &&
    lifetime === revision &&
    (!deviceId || snapshot.localDeviceId === deviceId)
  const assertObserved = (revision: number, deviceId: string) => {
    if (!observed(revision, deviceId))
      throw new DOMException('Stand-in instance owner changed', 'AbortError')
  }
  const updateCloudPrimaryDevice = async (deviceId: string) => {
    const currentAccount = observation?.readAccount?.() ?? observation?.account
    const publishNextAccount = observation?.publishAccount
    const cloud = services.personalAssistantAccountApi
    if (!currentAccount || !publishNextAccount || !cloud) return
    if (configuredPrimaryStandInDevice(currentAccount) === deviceId) return
    const definitions = currentAccount.definitions.map(entry => ({
      roleId: entry.roleId,
      name: assistantDefinitionName(entry) ?? '',
      prompt: entry.ghost.spec.systemPrompt,
      executionDeviceId:
        entry.roleId === '@primary' ? deviceId : entry.bot.spec?.execution_policy?.environment_id,
    }))
    try {
      publishNextAccount(await cloud.updateDefinitions(currentAccount.revision, definitions))
    } catch (cause) {
      const latest = await cloud.get?.().catch(() => null)
      if (latest) {
        publishNextAccount(latest)
        if (configuredPrimaryStandInDevice(latest) === deviceId) return
      }
      throw cause
    }
  }
  const markLocalStoppingTarget = async (localDeviceId: string, target: StandInBindingTarget) => {
    if (!api) throw new Error('Executor identity is unavailable')
    const saved = await api.binding(localDeviceId, 'markStoppingWithGeneration', undefined, target)
    const generation = localStopGeneration(saved, target)
    if (!generation) throw new Error('Executor did not record a stop marker generation')
    return generation
  }
  const stopDeviceIds = (deviceId: string) => {
    const device = findWorkbenchDevice(observation?.devices ?? [], deviceId)
    return device ? getWorkbenchDeviceIds(device) : [deviceId]
  }
  const sharedStopIntent = (account: PersonalAssistantAccount | undefined, deviceId: string) => {
    return getStandInAccountStopIntent(account, deviceId, observation?.devices ?? [])
  }
  const loadStopAccount = async () => {
    const cloud = services.personalAssistantAccountApi
    if (userId === LOCAL_USER.id || !cloud || !observation?.account) return undefined
    const account = await cloud.get()
    if (!account) throw new ApiError('Personal assistant account is unavailable', 404)
    return account
  }
  const accountForObservation = (owner: InstanceObservation, latest?: PersonalAssistantAccount) => {
    const observed = owner.readAccount?.() ?? owner.account
    if (
      latest &&
      (latest.revision !== observed?.revision ||
        configuredPrimaryStandInDevice(latest) !== configuredPrimaryStandInDevice(observed))
    ) {
      owner.publishAccount?.(latest)
    }
    return latest ?? observed
  }
  const clearStopIntent = async (
    localDeviceId: string,
    target: StandInBindingTarget,
    localPending: number | undefined,
    sharedPending?: PersonalAssistantStopIntent
  ) => {
    if (localPending !== undefined)
      await api!.binding(localDeviceId, 'clearStoppingIfGeneration', localPending, target)
    if (sharedPending) {
      await services.personalAssistantAccountApi!.updateStopIntent(
        sharedPending.deviceId,
        'clear',
        sharedPending.requestId
      )
    }
  }
  const confirmStoppedProfile = async (
    target: StandInBindingTarget,
    profile: PersonalStandInSettings
  ) => {
    const stopped = await api!.lifecycle(target.userId, target.deviceId, 'stop', profile.version)
    if (stopped.lifecycle?.status !== 'stopped')
      throw Object.assign(new Error('Stand-in cancellation is incomplete'), {
        code: 'stand_in_stop_incomplete',
      })
    return stopped
  }
  const beginRead = () => {
    const owner = observation
    if (!owner?.active || !listeners.size || snapshot.busy) return
    const revision = ++readRevision
    activeRead = revision
    scheduleReadinessRefresh()
    const epoch = activation
    const ownerRevision = lifetime
    const current = () =>
      observed(ownerRevision) &&
      observation?.active &&
      epoch === activation &&
      revision === readRevision
    const finish = () => {
      if (activeRead === revision) {
        activeRead = undefined
        scheduleReadinessRefresh()
      }
    }
    return { owner, current, finish }
  }
  const read = async (preserveMutationError = true, checkedAccount?: PersonalAssistantAccount) => {
    const attempt = beginRead()
    if (!attempt) return
    readinessAccountError = undefined
    const { owner, current, finish } = attempt
    try {
      // A new subscriber must not adopt a durable preparation while its previous
      // owner is still deciding whether to activate or cancel it.
      if (pendingSetup) {
        await pendingSetup
        if (!current()) return
      }
      const identity = await services.getLocalRuntimeSidebarIdentity?.()
      if (!identity || !api) throw new Error('Executor identity is unavailable')
      if (current()) {
        if (snapshot.localDeviceId && snapshot.localDeviceId !== identity.deviceId) {
          pinnedSelection = undefined
          verifiedProfile = undefined
        }
        publish({
          localDeviceId: identity.deviceId,
          ...(snapshot.localDeviceId && snapshot.localDeviceId !== identity.deviceId
            ? {
                binding: undefined,
                stoppedProfile: undefined,
                setupTarget: undefined,
                entryFailure: undefined,
              }
            : {}),
        })
      }
      const { account: stopAccount, error: accountError } = await (
        checkedAccount ? Promise.resolve(checkedAccount) : loadStopAccount()
      ).then(
        account => ({ account, error: null }),
        (cause: unknown) => ({
          account: undefined,
          error: { cause, fallback: 'load_settings_failed' as const },
        })
      )
      if (!current()) return
      if (accountError && accountAccessDeniedOrMissing(accountError.cause)) {
        invalidateAccountBinding(accountError.cause, accountError.fallback)
        return
      }
      if (stopAccount) nextReadinessAccountCheck = Date.now() + readinessAccountCheckIntervalMs
      const activeAccount = accountForObservation(owner, stopAccount)
      const configured = configuredPrimaryStandInDevice(activeAccount)
      if (accountNavigationOnly && !configured) {
        pinnedSelection = undefined
        verifiedProfile = undefined
        setupSelection = undefined
        publish({
          binding: { version: ++version, status: 'unbound', target: null },
          stoppedProfile: undefined,
          setupTarget: undefined,
          entryFailure: undefined,
          error: accountError,
        })
        return
      }
      const scope = selectionScope(configured, identity.deviceId, owner.devices, owner.connected)
      const selectionChanged = pinnedSelection?.scope !== scope
      let targetDeviceId: string
      if (pinnedSelection?.userId === userId && pinnedSelection.scope === scope) {
        targetDeviceId = pinnedSelection.deviceId
      } else {
        targetDeviceId = await resolvePrimaryStandInDevice({
          api,
          account: activeAccount,
          userId,
          localDeviceId: identity.deviceId,
          devices: owner.devices,
          connected: owner.connected,
          initialDeviceId,
        })
        if (!current()) return
        pinnedSelection = { userId, scope, deviceId: targetDeviceId }
      }
      const target: StandInBindingTarget = {
        userId,
        backendUrl: userId === LOCAL_USER.id ? '' : backendUrl,
        deviceId: targetDeviceId,
      }
      const mutationError =
        preserveMutationError &&
        sameTarget(snapshot.binding?.target, target) &&
        snapshot.error?.fallback === 'save_settings_failed'
          ? snapshot.error
          : null
      const savedBinding = await api.binding(identity.deviceId, 'get')
      if (!current()) return
      const nativeBinding = await retireAbandonedActivation(identity.deviceId, savedBinding)
      if (!current()) return
      const localPending = localStopGeneration(nativeBinding, target)
      const sharedPending = sharedStopIntent(stopAccount, targetDeviceId)
      const pendingStop =
        localPending !== undefined ||
        Boolean(sharedPending) ||
        (accountError !== null &&
          snapshot.binding?.status === 'stopping' &&
          sameTarget(snapshot.binding.target, target))
      if (!current()) return
      if (accountError !== null && targetDeviceId !== identity.deviceId) {
        publishReadFailure(target, pendingStop, accountError.cause)
        return
      }
      if (findWorkbenchDevice(owner.devices, targetDeviceId)?.status === 'offline') {
        publishReadFailure(
          target,
          pendingStop,
          Object.assign(new Error('Device offline'), { code: 'device_offline' })
        )
        return
      }
      let profile: PersonalStandInSettings
      try {
        profile = await api.personalGet(userId, targetDeviceId, {
          deviceSettingsOnly: true,
          includeReadinessRevision: true,
        })
      } catch (cause) {
        if (current()) publishReadFailure(target, pendingStop, cause)
        return
      }
      if (!current()) return
      const previousProfileVersion = profileFor(target)?.version
      verifiedProfile = { target, profile }
      const lifecycleStatus = profile.lifecycle?.status
      if (lifecycleStatus === 'stopped') {
        if (localPending !== undefined || sharedPending) {
          if ((sharedPending?.expectedVersion ?? 0) > profile.version) {
            publishBinding({ version: ++version, status: 'stopping', target })
            return
          }
          try {
            profile = await confirmStoppedProfile(target, profile)
          } catch (cause) {
            if (current()) publishReadFailure(target, true, cause)
            return
          }
          if (!current()) return
          verifiedProfile = { target, profile }
        }
        publishBinding({ version: ++version, status: 'stopped', target })
        publish({ stoppedProfile: profile, error: accountError ?? mutationError })
        if (pendingStop && current() && (sharedPending?.expectedVersion ?? 0) <= profile.version)
          await clearStopIntent(identity.deviceId, target, localPending, sharedPending)
        return
      }
      // Only the explicitly confirmed first activation uses the durable local binding.
      // Its target must still match the account, and a pending stop always takes priority.
      if (
        !accountNavigationOnly &&
        !pendingStop &&
        lifecycleStatus !== 'stopping' &&
        !accountError
      ) {
        if (nativeBinding.status === 'activating' && sameTarget(nativeBinding.target, target)) {
          const latest = await loadStopAccount()
          if (!current()) return
          if (latest && configuredPrimaryStandInDevice(latest) !== configured) {
            owner.publishAccount?.(latest)
            pinnedSelection = undefined
            return
          }
          if (sharedStopIntent(latest, target.deviceId)) {
            publishBinding({ version: ++version, status: 'stopping', target })
            return
          }
          publishBinding({ ...nativeBinding, version: ++version })
          if (
            activating?.version !== nativeBinding.version ||
            !sameTarget(activating.target, target)
          ) {
            // A recovered preparation never needs a new start when the
            // target profile has already been verified as active.
            const result = completeStandInActivation(api, identity.deviceId, nativeBinding).finally(
              () => {
                if (activating?.result === result) activating = undefined
              }
            )
            activating = { version: nativeBinding.version, target, result }
          }
          await activating.result
          if (!current()) return
        } else if (
          nativeBinding.status === 'unbound' &&
          (owner.newAccount ||
            (setupSelection &&
              sameTarget(setupSelection.target, target) &&
              setupSelection.configuredDevice === configured) ||
            (requireSetupConfirmation &&
              targetDeviceId === identity.deviceId &&
              !hasSavedStandIn(profile)))
        ) {
          publishBinding({ version: ++version, status: 'unbound', target: null })
          const entry = owner.entry
          setupSelection = { target, configuredDevice: configured, entry }
          if (entry && entry.kind !== 'home') {
            publish({ setupTarget: undefined, entryFailure: undefined, error: null })
            if (entry.kind !== 'identity') return
            const resolved = await resolveStandInEntry(
              owner.entryApi ?? api,
              entry,
              target,
              new Set([
                identity.deviceId,
                ...(owner.connected
                  ? availableStandInDevices(owner.devices).map(device => device.device_id)
                  : []),
              ]),
              { unbound: true }
            )
            if (!current()) return
            if (resolved.kind === 'error') {
              publish({ entryFailure: { entry, error: resolved.error } })
              return
            }
            if (resolved.deviceId !== target.deviceId) {
              publish({ entryFailure: { entry, error: 'conflict' } })
              return
            }
            if (requireSetupConfirmation) return
          }
          publish({ setupTarget: setupSelection.target, entryFailure: undefined, error: null })
          if (!requireSetupConfirmation) await mutate('setup', {})
          return
        }
      }
      setupSelection = undefined
      const status = lifecycleStatus === 'stopping' || pendingStop ? 'stopping' : 'active'
      // A read of the same binding and profile does not stale an open Stop confirmation.
      if (
        selectionChanged ||
        snapshot.binding?.status !== status ||
        !sameTarget(snapshot.binding.target, target) ||
        previousProfileVersion !== profile.version
      ) {
        publishBinding({ version: ++version, status, target })
      }
      if (status === 'active' && accountError) {
        readinessError = accountError
        readinessAccountError = accountError
        nextReadinessAccountCheck = Date.now() + readinessAccountCheckIntervalMs
      }
      publish({
        error: accountError ?? mutationError,
        initializingSources: status === 'active' ? profile.initializingSources : undefined,
      })
    } catch (cause) {
      if (current()) publish({ error: { cause, fallback: 'load_settings_failed' } })
    } finally {
      finish()
    }
  }
  async function refreshReadiness() {
    const binding = snapshot.binding
    if (!api || binding?.status !== 'active' || !binding.target || activeRead !== undefined) return
    const { target } = binding
    const previous = profileFor(target)
    if (!previous) return read()
    const attempt = beginRead()
    if (!attempt) return
    const { owner, current, finish } = attempt
    const accountChangesTarget = (account: PersonalAssistantAccount | undefined) =>
      Boolean(sharedStopIntent(account, target.deviceId)) ||
      pinnedSelection?.scope !==
        selectionScope(
          configuredPrimaryStandInDevice(account),
          snapshot.localDeviceId,
          owner.devices,
          owner.connected
        )
    const accountReadDenied = (cause: unknown) =>
      accountAccessDeniedOrMissing(cause) ||
      (cause instanceof Error && accountAccessDeniedOrMissing(cause.cause))
    const verifyAccount = async () => {
      // Another client can edit the account without updating this window's snapshot.
      let latest: PersonalAssistantAccount | undefined
      try {
        latest = await loadStopAccount()
      } catch (cause) {
        if (!current()) return false
        if (accountReadDenied(cause)) {
          readinessAccountError = undefined
          invalidateAccountBinding(cause, 'load_settings_failed')
          return false
        }
        nextReadinessAccountCheck = Date.now() + readinessAccountCheckIntervalMs
        readinessAccountError = { cause, fallback: 'load_settings_failed' }
        if (target.deviceId !== snapshot.localDeviceId) throw cause
        return true
      }
      if (!current()) return false
      nextReadinessAccountCheck = Date.now() + readinessAccountCheckIntervalMs
      readinessAccountError = undefined
      if (latest && accountChangesTarget(latest)) {
        await read(true, latest)
        return false
      }
      if (latest) accountForObservation(owner, latest)
      return current()
    }
    try {
      if (Date.now() >= nextReadinessAccountCheck) {
        if (!(await verifyAccount())) return
      }
      const revision = previous.readinessRevision
        ? (await api.personalReadiness(target.userId, target.deviceId)).readinessRevision
        : undefined
      if (!current()) return
      const profile =
        revision !== undefined && revision === previous.readinessRevision
          ? previous
          : await api.personalGet(target.userId, target.deviceId, {
              deviceSettingsOnly: true,
              includeReadinessRevision: true,
            })
      if (!current()) return
      if (profile.lifecycle?.status || profile.executionDeviceId !== previous.executionDeviceId) {
        await read()
        return
      }
      if (
        !profile.initializingSources?.length &&
        !readinessAccountError &&
        !(await verifyAccount())
      )
        return
      const error =
        readinessAccountError ?? (snapshot.error === readinessError ? null : snapshot.error)
      if (profile === previous && error === snapshot.error) return
      verifiedProfile = { target, profile }
      if (profile.version !== previous.version) publishBinding({ ...binding, version: ++version })
      publish({
        initializingSources: profile.initializingSources,
        error,
      })
      readinessError = readinessAccountError
    } catch (cause) {
      if (!current()) return
      if (accountReadDenied(cause)) {
        await read()
      } else {
        readinessError = publishReadFailure(target, false, cause)
      }
    } finally {
      finish()
    }
  }
  const mutate = async (
    operation: 'setup' | 'stop' | 'bind' | 'migrate' | 'initialize',
    input: {
      version?: number
      onStopAccepted?(accepted: boolean): void
      initializeTarget?(): Promise<void>
      target?: StandInBindingTarget
      roleId?: string
      primaryName?: string
      targetApi?: StandInExecutorApi
    }
  ) => {
    const owner = observation
    if (!listeners.size || !owner?.active || snapshot.busy || pendingSetup) return
    const binding = snapshot.binding
    const localDeviceId = snapshot.localDeviceId
    const revision = lifetime
    readRevision++
    activation++
    publish({ busy: true, error: null })
    let finishSetup: (() => void) | undefined
    try {
      if (operation === 'setup') {
        pendingSetup = new Promise<void>(resolve => {
          finishSetup = resolve
        })
        if (accountNavigationOnly) return
        const selection = setupSelection
        const target = snapshot.setupTarget
        if (
          !api ||
          !localDeviceId ||
          binding?.status !== 'unbound' ||
          !target ||
          !selection ||
          !sameTarget(selection.target, target)
        )
          return
        const mayActivate = () =>
          observed(revision, localDeviceId) &&
          observation?.active &&
          observation.entry === selection.entry &&
          observation.connected === ownerConnected &&
          (target.deviceId === localDeviceId ||
            (observation.connected &&
              availableStandInDevices(observation.devices).some(
                device => device.device_id === target.deviceId
              )))
        const ownerConnected = owner.connected
        const profile = await api.personalGet(target.userId, target.deviceId, {
          deviceSettingsOnly: true,
        })
        const latest = await loadStopAccount()
        if (!mayActivate()) return
        if (configuredPrimaryStandInDevice(latest) !== selection.configuredDevice) {
          if (latest) observation?.publishAccount?.(latest)
          pinnedSelection = undefined
          setupSelection = undefined
          refreshAfterMutation = true
          throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
        }
        const nativeBinding = await api.binding(localDeviceId, 'get')
        if (!mayActivate()) return
        if (
          nativeBinding.status !== 'unbound' ||
          localStopGeneration(nativeBinding, target) !== undefined ||
          sharedStopIntent(latest, target.deviceId)
        ) {
          refreshAfterMutation = true
          throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
        }
        const prepared = await api.binding(
          localDeviceId,
          'prepareBind',
          nativeBinding.version,
          target
        )
        if (prepared.status !== 'activating' || !sameTarget(prepared.target, target))
          throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
        abandonedActivation = { deviceId: localDeviceId, binding: prepared }
        try {
          if (!mayActivate()) return
          const confirmedAccount = await loadStopAccount()
          if (!mayActivate()) return
          if (
            configuredPrimaryStandInDevice(confirmedAccount) !== selection.configuredDevice ||
            sharedStopIntent(confirmedAccount, target.deviceId)
          ) {
            if (confirmedAccount) observation?.publishAccount?.(confirmedAccount)
            return
          }
          abandonedActivation = undefined
          publishBinding({ ...prepared, version: ++version })
          const ready = await activateStandInBinding(api, localDeviceId, prepared, profile.version)
          assertObserved(revision, localDeviceId)
          setupSelection = undefined
          publishBinding({ ...ready, version: ++version })
        } finally {
          if (abandonedActivation) {
            setupSelection = undefined
            refreshAfterMutation = true
            await retireAbandonedActivation(localDeviceId, prepared)
          }
        }
        return
      }
      if (operation === 'stop') {
        const expectedTarget = input.target ?? binding?.target
        if (!api || !binding?.target || !expectedTarget || !localDeviceId) return
        if (
          !sameTarget(binding.target, expectedTarget) ||
          (input.version !== undefined && binding.version !== input.version)
        ) {
          console.warn('[Wework] Assistant stop confirmation expired', {
            targetChanged: !sameTarget(binding.target, expectedTarget),
            confirmedVersion: input.version,
            currentVersion: binding.version,
            currentStatus: binding.status,
          })
          throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
        }
        // This is the profile observed when the user confirmed this target. It
        // must never be replaced with a profile read after the stop is recorded.
        const confirmedProfile = profileFor(expectedTarget)
        const latest = await loadStopAccount().catch(cause => {
          if (expectedTarget.deviceId !== localDeviceId || accountAccessDeniedOrMissing(cause))
            throw cause
          return undefined
        })
        if (latest && binding.status !== 'stopping') {
          assertObserved(revision, localDeviceId)
          const latestReachable = resolveReachableStandInDevice(
            configuredPrimaryStandInDevice(latest),
            localDeviceId,
            observation?.devices ?? []
          )
          if (latestReachable && latestReachable !== expectedTarget.deviceId) {
            console.warn('[Wework] Assistant stop target changed during account refresh')
            observation?.publishAccount?.(latest)
            pinnedSelection = undefined
            refreshAfterMutation = true
            throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
          }
        }
        const target = expectedTarget
        if (target.deviceId !== localDeviceId && !latest)
          throw new Error('Personal assistant account is unavailable')
        let localPending = localStopGeneration(await api.binding(localDeviceId, 'get'), target)
        assertObserved(revision, localDeviceId)
        let sharedPending = sharedStopIntent(latest, target.deviceId)
        const remoteStop = Boolean(latest && target.deviceId !== localDeviceId)
        if (remoteStop) {
          const expectedRequestId =
            stopDeviceIds(target.deviceId)
              .map(id => latest?.stopIntentGenerations?.[id])
              .find(id => id !== undefined) ?? null
          const expectedVersion = confirmedProfile?.version ?? sharedPending?.expectedVersion
          const requestId =
            sharedPending && sharedPending.expectedVersion === expectedVersion
              ? sharedPending.requestId
              : crypto.randomUUID()
          const marked = await services
            .personalAssistantAccountApi!.updateStopIntent(
              target.deviceId,
              'mark',
              requestId,
              expectedRequestId,
              expectedVersion
            )
            .catch(cause => {
              if (cause instanceof ApiError && cause.status === 409) refreshAfterMutation = true
              throw cause
            })
          sharedPending = sharedStopIntent(marked, target.deviceId)
          if (
            !sharedPending ||
            sharedPending.requestId !== requestId ||
            sharedPending.expectedVersion !== expectedVersion
          ) {
            refreshAfterMutation = true
            throw new Error('Personal assistant stop request is no longer pending')
          }
        } else {
          localPending = await markLocalStoppingTarget(localDeviceId, target)
        }
        assertObserved(revision, localDeviceId)
        publishBinding({ version: ++version, status: 'stopping', target })
        input.onStopAccepted?.(true)
        let stopped: PersonalStandInSettings
        if (remoteStop && sharedPending) {
          // An unreachable target may have no verified version. Record its
          // pending intent and let a later explicit retry confirm a new version.
          if (!confirmedProfile || sharedPending.expectedVersion !== confirmedProfile.version) {
            refreshAfterMutation = true
            return
          }
          const confirmed = sharedStopIntent(await loadStopAccount(), target.deviceId)
          assertObserved(revision, localDeviceId)
          if (
            confirmed?.requestId !== sharedPending.requestId ||
            confirmed.expectedVersion !== sharedPending.expectedVersion
          ) {
            refreshAfterMutation = true
            throw Object.assign(new Error('Stop request changed'), { code: 'version_conflict' })
          }
          stopped = await confirmStoppedProfile(target, confirmedProfile)
        } else {
          stopped = await api.lifecycle(target.userId, target.deviceId, 'stop')
        }
        assertObserved(revision, localDeviceId)
        if (stopped.lifecycle?.status !== 'stopped') {
          throw Object.assign(new Error('Stand-in cancellation is incomplete'), {
            code: 'stand_in_stop_incomplete',
          })
        }
        if (observed(revision, localDeviceId)) {
          verifiedProfile = { target, profile: stopped }
          publishBinding({ version: ++version, status: 'stopped', target })
          publish({ stoppedProfile: stopped })
        }
        await clearStopIntent(localDeviceId, target, localPending, sharedPending)
        return
      }
      if (!api || !localDeviceId || !input.target) {
        if (operation === 'migrate' || operation === 'initialize')
          throw new StandInMigrationError('not_stopped')
        return
      }
      const target = normalizeStandInBindingTarget(
        input.target,
        localDeviceId,
        observation?.devices
      )
      const localPending = localStopGeneration(await api.binding(localDeviceId, 'get'), target)
      assertObserved(revision, localDeviceId)
      if (target.userId !== userId) throw new StandInMigrationError('not_stopped')
      let role: Awaited<ReturnType<typeof migrateStandIn>> | 'initialized' | undefined
      if (operation === 'initialize') role = 'initialized'
      if (operation === 'migrate') {
        const source = binding?.target
        const secondaryRole = input.roleId && input.roleId !== '@primary'
        if (!source) throw new StandInMigrationError('not_stopped')
        if (source.deviceId === target.deviceId) throw new StandInMigrationError('same_device')
        if (binding.status !== 'stopped') {
          // A direct device switch never cancels the old device. When the source
          // cannot be migrated, the explicit recovery action selects a fresh destination.
          const canRecover = !secondaryRole && input.initializeTarget
          if (binding.status === 'stopping') {
            if (!canRecover) throw new StandInMigrationError('not_stopped')
            role = 'initialized'
          } else {
            try {
              const profile = await api.personalGet(source.userId, source.deviceId, {
                deviceSettingsOnly: true,
              })
              if (profile.lifecycle?.status !== 'stopped')
                throw new StandInMigrationError('not_stopped')
            } catch (cause) {
              if (
                !canRecover ||
                (!isStandInDeviceUnreachable(cause) && !requiresStandInUpgrade(cause))
              )
                throw cause
              role = 'initialized'
            }
          }
        }
        if (!role) {
          try {
            role = await migrateStandIn(api, {
              sourceUser: source.userId,
              sourceDevice: source.deviceId,
              roleId: input.roleId,
              targetUser: target.userId,
              targetDevice: target.deviceId,
              primaryName: input.primaryName!,
              targetApi: input.targetApi,
              assertOwnership: () => assertObserved(revision, localDeviceId),
            })
          } catch (cause) {
            if (
              secondaryRole ||
              !(cause instanceof StandInMigrationSourceUnavailable) ||
              !input.initializeTarget
            )
              throw cause
            role = 'initialized'
          }
        }
        if (secondaryRole) return role
      }
      assertObserved(revision, localDeviceId)
      await updateCloudPrimaryDevice(target.deviceId)
      assertObserved(revision, localDeviceId)
      pinnedSelection = {
        userId: target.userId,
        scope: selectionScope(
          configuredPrimaryStandInDevice(observation?.readAccount?.() ?? observation?.account),
          localDeviceId,
          observation?.devices ?? [],
          observation?.connected ?? false
        ),
        deviceId: target.deviceId,
      }
      let status = verifiedStatus(target)
      let accessDenied = false
      try {
        // Observe the target before the account marker. The Executor checks this
        // version atomically, so a stop completed between the marker read and
        // start cannot be unintentionally reversed.
        let profile = await api.personalGet(target.userId, target.deviceId, {
          deviceSettingsOnly: true,
        })
        assertObserved(revision, localDeviceId)
        verifiedProfile = { target, profile }
        status = verifiedStatus(target)
        const latest = await loadStopAccount()
        assertObserved(revision, localDeviceId)
        if (target.deviceId !== localDeviceId && !latest)
          throw new Error('Personal assistant account is unavailable')
        if (latest && configuredPrimaryStandInDevice(latest) !== target.deviceId) {
          observation?.publishAccount?.(latest)
          pinnedSelection = undefined
          throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
        }
        const sharedPending = sharedStopIntent(latest, target.deviceId)
        const pendingStop = localPending !== undefined || Boolean(sharedPending)
        if (pendingStop) {
          // A recorded stop can still be pending when the remote device is online again.
          // Selecting that device must not restart it or discard the stop request.
          status = 'stopping'
          if (
            profile.lifecycle?.status !== 'stopped' ||
            (sharedPending?.expectedVersion ?? 0) > profile.version
          )
            return role
          profile = await confirmStoppedProfile(target, profile)
          assertObserved(revision, localDeviceId)
          verifiedProfile = { target, profile }
          await clearStopIntent(localDeviceId, target, localPending, sharedPending)
          assertObserved(revision, localDeviceId)
          const afterClear = await loadStopAccount()
          assertObserved(revision, localDeviceId)
          if (afterClear && configuredPrimaryStandInDevice(afterClear) !== target.deviceId) {
            observation?.publishAccount?.(afterClear)
            pinnedSelection = undefined
            throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
          }
          if (sharedStopIntent(afterClear, target.deviceId)) return role
          status = 'stopped'
        }
        const started = await api.lifecycle(
          target.userId,
          target.deviceId,
          'start',
          profile.version
        )
        if (started.lifecycle?.status) throw new Error('Stand-in start was not confirmed')
        assertObserved(revision, localDeviceId)
        verifiedProfile = { target, profile: started }
        status = 'active'
        if (observed(revision, localDeviceId)) return role
      } catch (cause) {
        accessDenied = accountAccessDeniedOrMissing(cause)
        throw cause
      } finally {
        if (!accessDenied && observed(revision, localDeviceId)) {
          publishBinding({ version: ++version, status, target })
          if (status === 'stopped') publish({ stoppedProfile: profileFor(target) })
        }
      }
    } catch (cause) {
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
      if (code === 'version_conflict' || code === 'stand_in_stop_incomplete')
        refreshAfterMutation = true
      if (accountAccessDeniedOrMissing(cause) || code === 'version_conflict')
        input.onStopAccepted?.(false)
      if (observed(revision, localDeviceId)) {
        if (accountAccessDeniedOrMissing(cause))
          invalidateAccountBinding(cause, 'save_settings_failed')
        else publish({ error: { cause, fallback: 'save_settings_failed' } })
      } else input.onStopAccepted?.(false)
      if (operation === 'migrate' || operation === 'bind' || operation === 'initialize') throw cause
    } finally {
      if (finishSetup) {
        pendingSetup = undefined
        finishSetup()
      }
      if (observed(revision, localDeviceId)) {
        const setupScopeChanged =
          operation === 'setup' &&
          (owner.entry !== observation?.entry ||
            owner.connected !== observation?.connected ||
            owner.devices !== observation?.devices)
        publish({ busy: false, ...(setupScopeChanged ? { setupTarget: undefined } : {}) })
        if (refreshAfterMutation || setupScopeChanged) {
          refreshAfterMutation = false
          void read()
        }
      }
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(owner: InstanceObservation, listener: () => void) {
      const previous = observation
      observation = owner
      listeners.add(listener)
      const targetId = snapshot.binding?.target?.deviceId
      const stopStateChanged =
        targetId !== undefined &&
        sharedStopIntent(previous?.account, targetId)?.requestId !==
          sharedStopIntent(owner.account, targetId)?.requestId
      const configuredDeviceChanged =
        configuredPrimaryStandInDevice(previous?.account) !==
        configuredPrimaryStandInDevice(owner.account)
      const changed =
        !previous ||
        previous.active !== owner.active ||
        previous.connected !== owner.connected ||
        previous.devices !== owner.devices ||
        previous.entry !== owner.entry ||
        previous.entryApi !== owner.entryApi ||
        previous.newAccount !== owner.newAccount ||
        previous.entryRequestKey !== owner.entryRequestKey ||
        configuredDeviceChanged ||
        stopStateChanged
      if (!previous || previous.active !== owner.active || previous.entry !== owner.entry)
        activation++
      scheduleReadinessRefresh()
      if (changed) {
        readRevision++
        if (owner.active && !snapshot.busy) void read()
        else if (owner.active && (stopStateChanged || configuredDeviceChanged))
          refreshAfterMutation = true
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) scheduleReadinessRefresh()
        queueMicrotask(() => {
          if (listeners.size) return
          readRevision++
          lifetime++
          activation++
          observation = undefined
          refreshAfterMutation = false
          readinessError = undefined
          readinessAccountError = undefined
          publish({ busy: false })
        })
      }
    },
    stop: async (targetOrVersion?: StandInBindingTarget | number, expectedVersion?: number) => {
      let accepted = false
      await mutate('stop', {
        ...(typeof targetOrVersion === 'number'
          ? { version: targetOrVersion }
          : { target: targetOrVersion, version: expectedVersion }),
        onStopAccepted: value => {
          accepted = value
        },
      })
      return accepted
    },
    setup: async () => {
      const target = snapshot.setupTarget
      await mutate('setup', {})
      return (
        !snapshot.error &&
        snapshot.binding?.status === 'active' &&
        sameTarget(snapshot.binding.target, target)
      )
    },
    bind: async (target: StandInBindingTarget) => {
      await mutate('bind', { target })
    },
    migrate: (
      target: StandInBindingTarget,
      roleId: string | undefined,
      primaryName: string,
      targetApi?: StandInExecutorApi,
      initializeTarget?: () => Promise<void>
    ) => mutate('migrate', { target, roleId, primaryName, targetApi, initializeTarget }),
    initializeOnDevice: (target: StandInBindingTarget, initializeTarget: () => Promise<void>) =>
      mutate('initialize', { target, initializeTarget }),
    reload: () => {
      void read(false)
    },
  }
}

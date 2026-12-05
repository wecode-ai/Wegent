import {
  assistantDefinitionName,
  type PersonalAssistantAccount,
  type PersonalAssistantStopIntent,
} from '@/api/personalAssistantAccount'
import { LOCAL_USER } from '@/api/local/localSession'
import type { StandInBindingTarget, StandInExecutorApi } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import {
  isCloudDevice,
  isRemoteDevice,
  isRemoteTaskDevice,
  isUsableDevice,
} from '@/lib/device-capabilities'
import {
  AmbiguousExecutorIdentityError,
  createWorkbenchDeviceResolver,
  findWorkbenchDevice,
  getWorkbenchDeviceIds,
  isLocalWorkbenchDeviceAlias,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { availableStandInDevices } from './standInDevices'
import { hasSavedStandIn } from './standInLocalInstanceSource'
import {
  getLocalRuntimeSourceIdentity,
  type LocalRuntimeSidebarIdentity,
} from '@/lib/local-runtime-sidebar-identity'

function nativeIdentity(device: DeviceInfo) {
  const identity = getLocalRuntimeSourceIdentity(device)
  return device.device_type === 'local' &&
    isUsableDevice(device) &&
    identity?.provenance === 'local-ipc' &&
    identity.deviceId === device.device_id &&
    identity.runtimeInstanceId === device.runtime_instance_id
    ? identity
    : undefined
}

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
  return resolveReachableDevice(candidate, localDeviceId, deviceId =>
    findWorkbenchDevice(devices, deviceId)
  )
}

function resolveReachableDevice(
  candidate: string | undefined,
  localDeviceId: string,
  find: (deviceId: string) => DeviceInfo | null
): string | undefined {
  const trimmed = candidate?.trim()
  if (!trimmed) return undefined
  if (localDeviceId && (trimmed === localDeviceId || isLocalWorkbenchDeviceAlias(trimmed))) {
    return localDeviceId
  }
  const matched = find(trimmed)
  if (!matched) {
    return !isLocalDesktopDeviceId(trimmed) ? trimmed : undefined
  }
  if (matched.device_type === 'local') return localDeviceId || matched.device_id
  if (isCloudDevice(matched) || isRemoteDevice(matched) || isRemoteTaskDevice(matched)) {
    return matched.device_id
  }
  return undefined
}

type PinnedSelection = { deviceId: string; configuredDevice?: string }

function createStopIntentIndex(idsFor: (device: DeviceInfo) => string[]) {
  let observed = false
  let indexed: PersonalAssistantAccount | undefined
  let revision: string | undefined
  const addresses = new Map<string, { intent: PersonalAssistantStopIntent; order: number }>()
  const matches = new Map<DeviceInfo, PersonalAssistantStopIntent | undefined>()
  const reset = () => {
    observed = false
    indexed = undefined
    revision = undefined
    addresses.clear()
    matches.clear()
  }
  return {
    reset,
    find(
      account: PersonalAssistantAccount | undefined,
      device: DeviceInfo | null,
      deviceId: string
    ) {
      if (!observed || indexed !== account || revision !== account?.revision) {
        reset()
        observed = true
        indexed = account
        revision = account?.revision
        for (const [order, intent] of (account?.stopIntents ?? []).entries()) {
          if (!addresses.has(intent.deviceId)) addresses.set(intent.deviceId, { intent, order })
        }
      }
      if (!device) return addresses.get(deviceId)?.intent
      if (!matches.has(device)) {
        let first: { intent: PersonalAssistantStopIntent; order: number } | undefined
        for (const alias of idsFor(device)) {
          const candidate = addresses.get(alias)
          if (candidate && (!first || candidate.order < first.order)) first = candidate
        }
        matches.set(device, first?.intent)
      }
      return matches.get(device)
    },
  }
}

/** Retain only the current catalog's index; unrelated notifications cannot cancel its target read. */
export function createStandInDeviceCatalog() {
  let devices: DeviceInfo[] | undefined
  let nativeOwner: LocalRuntimeSidebarIdentity | undefined
  let ambiguousNativeOwner = false
  let resolver: ReturnType<typeof createWorkbenchDeviceResolver<DeviceInfo>> | undefined
  let preferred: string | undefined
  const availableIds = new Set<string>()
  const identities = new Map<DeviceInfo, { ids: string[]; fingerprint: string }>()
  const identityFor = (device: DeviceInfo) => {
    let identity = identities.get(device)
    if (!identity) {
      const ids = getWorkbenchDeviceIds(device)
      identity = { ids, fingerprint: [...new Set(ids)].sort().join('\0') }
      identities.set(device, identity)
    }
    return identity
  }
  const stopIntents = createStopIntentIndex(device => identityFor(device).ids)
  const find = (deviceId: string) => {
    try {
      return resolver?.resolve(deviceId) ?? null
    } catch (cause) {
      if (cause instanceof AmbiguousExecutorIdentityError) return null
      throw cause
    }
  }
  const reachable = (candidate: string | undefined, localDeviceId: string) =>
    resolveReachableDevice(candidate, localDeviceId, find)
  const targetState = (selection: PinnedSelection, localDeviceId: string) => {
    const device = find(selection.deviceId)
    return [
      reachable(selection.configuredDevice, localDeviceId),
      device?.device_id,
      device?.status,
      device?.device_type,
      device?.bind_shell,
      device?.execution_target_id,
      device?.app_device_id,
      device?.socket_device_id,
      device?.runtime_instance_id,
      device ? isRemoteTaskDevice(device) : false,
      device ? identityFor(device).fingerprint : selection.deviceId,
    ] as const
  }
  const matchesLocalIdentity = (identity: LocalRuntimeSidebarIdentity) =>
    !ambiguousNativeOwner &&
    nativeOwner?.deviceId === identity.deviceId &&
    nativeOwner?.runtimeInstanceId === identity.runtimeInstanceId &&
    identity.provenance === 'local-ipc'
  return {
    find,
    localIdentity: () => (ambiguousNativeOwner ? undefined : nativeOwner),
    reachable,
    stopIntent(account: PersonalAssistantAccount | undefined, deviceId: string) {
      return stopIntents.find(account, find(deviceId), deviceId)
    },
    available: (deviceId: string) => availableIds.has(deviceId),
    preferred: (connected: boolean) => (connected ? preferred : undefined),
    ids: (deviceId: string) => {
      const device = find(deviceId)
      return device ? identityFor(device).ids : [deviceId]
    },
    observe(
      next: DeviceInfo[],
      selection: PinnedSelection | undefined,
      localDeviceId: string,
      pendingIdentity?: LocalRuntimeSidebarIdentity | null
    ) {
      if (devices === next) return false
      const previous =
        pendingIdentity === undefined && selection?.configuredDevice && localDeviceId
          ? targetState(selection, localDeviceId)
          : undefined
      devices = next
      resolver = createWorkbenchDeviceResolver(next)
      preferred = undefined
      nativeOwner = undefined
      ambiguousNativeOwner = false
      availableIds.clear()
      let defaultFound = false
      for (const device of next) {
        const identity = nativeIdentity(device)
        if (identity) {
          if (
            nativeOwner &&
            (nativeOwner.deviceId !== identity.deviceId ||
              nativeOwner.runtimeInstanceId !== identity.runtimeInstanceId)
          )
            ambiguousNativeOwner = true
          else nativeOwner = identity
        }
        if (!(isCloudDevice(device) || isRemoteDevice(device)) || !isUsableDevice(device)) continue
        availableIds.add(device.device_id)
        if (!preferred || (device.is_default && !defaultFound)) preferred = device.device_id
        if (device.is_default) defaultFound = true
      }
      identities.clear()
      stopIntents.reset()
      if (pendingIdentity !== undefined)
        return pendingIdentity === null || !matchesLocalIdentity(pendingIdentity)
      if (!previous || previous[0] !== selection?.deviceId) return true
      const current = targetState(selection!, localDeviceId)
      return previous.some((value, index) => value !== current[index])
    },
    reset() {
      devices = undefined
      nativeOwner = undefined
      ambiguousNativeOwner = false
      resolver = undefined
      preferred = undefined
      availableIds.clear()
      identities.clear()
      stopIntents.reset()
    },
  }
}

type StandInDeviceCatalog = ReturnType<typeof createStandInDeviceCatalog>

export function configuredPrimaryStandInDevice(
  account: PersonalAssistantAccount | undefined
): string | undefined {
  return account?.definitions
    .find(entry => entry.roleId === '@primary')
    ?.bot.spec?.execution_policy?.environment_id?.trim()
}

export function preferredStandInDevice(
  connected: boolean,
  devices: DeviceInfo[]
): string | undefined {
  if (!connected) return undefined
  const available = availableStandInDevices(devices)
  return (available.find(device => device.is_default) ?? available[0])?.device_id
}

interface PrimaryDeviceOptions {
  api: StandInExecutorApi
  account?: PersonalAssistantAccount
  userId: number
  localDeviceId: string
  connected: boolean
  initialDeviceId?: string
}

export function resolvePrimaryStandInDevice(
  options: PrimaryDeviceOptions & { devices: DeviceInfo[] }
): Promise<string> {
  return resolvePrimaryDevice(
    options,
    (candidate, localDeviceId) =>
      resolveReachableStandInDevice(candidate, localDeviceId, options.devices),
    connected => preferredStandInDevice(connected, options.devices)
  )
}

export function resolveIndexedPrimaryStandInDevice({
  catalog,
  ...options
}: PrimaryDeviceOptions & { catalog: StandInDeviceCatalog }): Promise<string> {
  return resolvePrimaryDevice(options, catalog.reachable, catalog.preferred)
}

async function resolvePrimaryDevice(
  { api, account, userId, localDeviceId, connected, initialDeviceId }: PrimaryDeviceOptions,
  resolve: (candidate: string | undefined, localDeviceId: string) => string | undefined,
  preferred: (connected: boolean) => string | undefined
): Promise<string> {
  const configured = configuredPrimaryStandInDevice(account)
  const reachable = resolve(configured, localDeviceId)
  if (reachable) return reachable
  const routeDevice = resolve(initialDeviceId, localDeviceId)
  if (routeDevice) return routeDevice
  const owned = await api.personalGet(userId, localDeviceId, { deviceSettingsOnly: true })
  if (hasSavedStandIn(owned)) return localDeviceId
  return preferred(connected) ?? localDeviceId
}

export const standInSelectionScope = (
  userId: number,
  configured: string | undefined,
  localDeviceId: string,
  catalog: StandInDeviceCatalog,
  connected: boolean
) => {
  const reachable = catalog.reachable(configured, localDeviceId)
  return JSON.stringify([
    userId,
    configured ?? '',
    localDeviceId,
    reachable ?? '',
    reachable ? '' : (catalog.preferred(connected) ?? ''),
  ])
}

export async function updatePrimaryStandInDevice(
  cloud: WorkbenchServices['personalAssistantAccountApi'],
  account: PersonalAssistantAccount | undefined,
  publishAccount: ((account: PersonalAssistantAccount) => void) | undefined,
  deviceId: string
): Promise<void> {
  if (!account || !publishAccount || !cloud) return
  if (configuredPrimaryStandInDevice(account) === deviceId) return
  const definitions = account.definitions.map(entry => ({
    roleId: entry.roleId,
    name: assistantDefinitionName(entry) ?? '',
    prompt: entry.ghost.spec.systemPrompt,
    executionDeviceId:
      entry.roleId === '@primary' ? deviceId : entry.bot.spec?.execution_policy?.environment_id,
  }))
  try {
    publishAccount(await cloud.updateDefinitions(account.revision, definitions))
  } catch (cause) {
    const latest = await cloud.get?.().catch(() => null)
    if (latest) {
      publishAccount(latest)
      if (configuredPrimaryStandInDevice(latest) === deviceId) return
    }
    throw cause
  }
}

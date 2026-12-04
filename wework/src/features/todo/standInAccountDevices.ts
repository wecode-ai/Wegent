import {
  assistantDefinitionName,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import { LOCAL_USER } from '@/api/local/localSession'
import type { StandInBindingTarget, StandInExecutorApi } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { isCloudDevice, isRemoteDevice, isRemoteTaskDevice } from '@/lib/device-capabilities'
import {
  findWorkbenchDevice,
  getWorkbenchDeviceIds,
  isLocalWorkbenchDeviceAlias,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { availableStandInDevices } from './standInDevices'
import { hasSavedStandIn } from './standInLocalInstanceSource'

export const isLocalDesktopDeviceId = (deviceId: string) =>
  isLocalWorkbenchDeviceAlias(deviceId) || deviceId.trim().startsWith('electron-')

export function standInDeviceIds(deviceId: string, devices: DeviceInfo[]): string[] {
  const device = findWorkbenchDevice(devices, deviceId)
  return device ? getWorkbenchDeviceIds(device) : [deviceId]
}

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

export function preferredStandInDevice(
  connected: boolean,
  devices: DeviceInfo[]
): string | undefined {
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

export const standInSelectionScope = (
  userId: number,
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

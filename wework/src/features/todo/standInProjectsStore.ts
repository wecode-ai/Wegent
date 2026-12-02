import { LOCAL_USER } from '@/api/local/localSession'
import {
  subscribePersonalAssistantAccount,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import { subscribePersonalStandIn } from '@/api/personalStandIn'
import {
  isStandInBindingOwner,
  subscribeStandInSettings,
  type StandInProjectSettings,
} from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { getWorkbenchDeviceIds } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import {
  configuredPrimaryStandInDevice,
  resolveReachableStandInDevice,
} from './standInAccountInstanceSource'
import { getStandInAccountStopIntent, localStopGeneration } from './standInLocalInstanceSource'

interface AccountScope {
  primaryDeviceId: string | undefined
  rolesByDevice: Map<string, Set<string>>
  definedRoleIds: Set<string>
  retiredRoleIds: Set<string>
}

interface ResolvedTargets {
  targets: string[]
  accountScope: AccountScope | null
}

const rowKey = (value: StandInProjectSettings) =>
  `${value.projectStore}:${value.projectId}:${value.id ?? '@primary'}`

function devicesSignature(devices: DeviceInfo[]): string {
  return devices
    .map(
      device =>
        `${getWorkbenchDeviceIds(device).join(',')}:${device.device_type ?? ''}:${device.status}`
    )
    .sort()
    .join('\n')
}

export function isStandInProjectAutomatic(row: StandInProjectSettings): boolean {
  return row.enabled && row.handlingPolicy?.automatic !== false
}

function resolveAccountScope(
  account: PersonalAssistantAccount,
  localDeviceId: string,
  devices: DeviceInfo[],
  onlineIds: ReadonlySet<string>
): AccountScope {
  const configuredPrimary = configuredPrimaryStandInDevice(account)
  const isReachable = (deviceId: string) =>
    (deviceId === localDeviceId || onlineIds.has(deviceId)) &&
    !getStandInAccountStopIntent(account, deviceId, devices)
  const rawPrimary = resolveReachableStandInDevice(configuredPrimary, localDeviceId, devices)
  const primaryDeviceId = rawPrimary && isReachable(rawPrimary) ? rawPrimary : undefined
  const retiredRoleIds = new Set(account.retiredRoleIds)
  const definedRoleIds = new Set(account.definitions.map(entry => entry.roleId))
  const rolesByDevice = new Map<string, Set<string>>()
  for (const definition of account.definitions) {
    if (definition.roleId !== '@primary' && retiredRoleIds.has(definition.roleId)) continue
    const candidate =
      definition.bot.spec?.execution_policy?.environment_id?.trim() || configuredPrimary
    const resolved = resolveReachableStandInDevice(candidate, localDeviceId, devices)
    if (!resolved || !isReachable(resolved)) continue
    const roles = rolesByDevice.get(resolved) ?? new Set<string>()
    roles.add(definition.roleId)
    rolesByDevice.set(resolved, roles)
  }
  return { primaryDeviceId, rolesByDevice, definedRoleIds, retiredRoleIds }
}

function isRoleAuthorizedOnDevice(
  scope: AccountScope | null,
  deviceId: string,
  row: StandInProjectSettings
): boolean {
  if (!scope) return true
  const roleId = row.id ?? '@primary'
  if (scope.retiredRoleIds.has(roleId)) return false
  if (scope.definedRoleIds.has(roleId)) {
    return scope.rolesByDevice.get(deviceId)?.has(roleId) ?? false
  }
  return scope.primaryDeviceId === deviceId
}

async function resolveFallbackLocalTarget(
  services: WorkbenchServices,
  localDeviceId: string,
  userId: number
): Promise<string[]> {
  if (!localDeviceId || !services.standInApi) return []
  try {
    const binding = await services.standInApi.binding(localDeviceId, 'get')
    if (
      binding.status === 'active' &&
      binding.target?.deviceId === localDeviceId &&
      isStandInBindingOwner(binding.target.userId, userId) &&
      localStopGeneration(binding, binding.target) === undefined
    ) {
      return [localDeviceId]
    }
  } catch {
    // Ignore local binding read errors when cloud account is already unavailable.
  }
  return []
}

async function resolveStandInProjectTargets(
  services: WorkbenchServices,
  devices: DeviceInfo[],
  localDeviceId: string,
  userId: number,
  accountOverride?: PersonalAssistantAccount
): Promise<ResolvedTargets> {
  if (userId === LOCAL_USER.id) {
    return { targets: localDeviceId ? [localDeviceId] : [], accountScope: null }
  }
  const onlineIds = new Set(
    devices
      .filter(device => device.status === 'online' || device.status === 'busy')
      .map(device => device.device_id)
  )
  if (services.personalAssistantAccountApi) {
    try {
      const account =
        accountOverride !== undefined
          ? accountOverride
          : await services.personalAssistantAccountApi.get()
      if (!account) return { targets: [], accountScope: null }
      const accountScope = resolveAccountScope(account, localDeviceId, devices, onlineIds)
      return { targets: [...accountScope.rolesByDevice.keys()], accountScope }
    } catch {
      const targets = await resolveFallbackLocalTarget(services, localDeviceId, userId)
      return { targets, accountScope: null }
    }
  }
  const targets = new Set<string>()
  for (const device of devices) {
    if (device.status !== 'online' && device.status !== 'busy') continue
    targets.add(device.device_type === 'local' && localDeviceId ? localDeviceId : device.device_id)
  }
  if (localDeviceId) targets.add(localDeviceId)
  return { targets: [...targets], accountScope: null }
}

/** Device responses merge only saves made since that read began. */
export function createStandInProjectsStore(services: WorkbenchServices, userId: number) {
  let settings: StandInProjectSettings[] = []
  const rowsByDevice = new Map<string, StandInProjectSettings[]>()
  let devices: DeviceInfo[] = []
  let signature = ''
  let epoch = 0
  let disconnect: (() => void) | undefined
  let triggerRefresh: ((accountOverride?: PersonalAssistantAccount) => Promise<void>) | undefined
  const listeners = new Set<() => void>()
  const publish = () => {
    settings = [...rowsByDevice.values()].flat()
    listeners.forEach(listener => listener())
  }
  const connect = () => {
    const generation = ++epoch
    let mutation = 0
    let refreshRevision = 0
    let localDeviceId = ''
    let activeTargets = new Set<string>()
    let accountScope: AccountScope | null = null
    const changes = new Map<
      string,
      { deviceId: string; value: StandInProjectSettings; mutation: number }
    >()
    const requests = new Map<string, number>()
    const current = () => generation === epoch && listeners.size > 0
    const findTargetDevice = (candidate: string) => {
      if (activeTargets.has(candidate)) return candidate
      const resolved = resolveReachableStandInDevice(candidate, localDeviceId, devices)
      return resolved && activeTargets.has(resolved) ? resolved : undefined
    }
    const loadDevice = async (deviceId: string, forceRefresh = false) => {
      const revision = (requests.get(deviceId) ?? 0) + 1
      requests.set(deviceId, revision)
      const startedAt = mutation
      const rows = await (forceRefresh
        ? services.standInApi?.list(userId, deviceId, true)
        : services.standInApi?.list(userId, deviceId))
      if (
        !current() ||
        !rows ||
        requests.get(deviceId) !== revision ||
        !activeTargets.has(deviceId)
      )
        return
      const authorized = rows.filter(row => isRoleAuthorizedOnDevice(accountScope, deviceId, row))
      const changed = [...changes.values()].filter(
        change =>
          change.mutation > startedAt &&
          change.deviceId === deviceId &&
          isRoleAuthorizedOnDevice(accountScope, deviceId, change.value)
      )
      const replacements = new Map(changed.map(change => [rowKey(change.value), change.value]))
      rowsByDevice.set(deviceId, [
        ...authorized.map(row => replacements.get(rowKey(row)) ?? row),
        ...changed
          .map(change => change.value)
          .filter(row => !authorized.some(existing => rowKey(existing) === rowKey(row))),
      ])
      publish()
    }
    const refreshAll = async (accountOverride?: PersonalAssistantAccount) => {
      const revision = ++refreshRevision
      const identity = await services.getLocalRuntimeSidebarIdentity?.()
      if (!current() || revision !== refreshRevision) return
      localDeviceId = identity?.deviceId ?? ''
      const resolved = await resolveStandInProjectTargets(
        services,
        devices,
        localDeviceId,
        userId,
        accountOverride
      )
      if (!current() || revision !== refreshRevision) return
      const nextTargets = new Set(resolved.targets)
      let removed = false
      for (const deviceId of [...rowsByDevice.keys()]) {
        if (!nextTargets.has(deviceId)) {
          requests.set(deviceId, (requests.get(deviceId) ?? 0) + 1)
          rowsByDevice.delete(deviceId)
          removed = true
        }
      }
      activeTargets = nextTargets
      accountScope = resolved.accountScope
      for (const [deviceId, rows] of [...rowsByDevice.entries()]) {
        const authorized = rows.filter(row => isRoleAuthorizedOnDevice(accountScope, deviceId, row))
        if (authorized.length !== rows.length) {
          if (authorized.length) rowsByDevice.set(deviceId, authorized)
          else rowsByDevice.delete(deviceId)
          removed = true
        }
      }
      if (removed || (!nextTargets.size && settings.length > 0)) publish()
      await Promise.allSettled([...nextTargets].map(deviceId => loadDevice(deviceId)))
    }
    triggerRefresh = refreshAll
    const unsubscribe = subscribeStandInSettings(value => {
      if (!current() || value.userId !== userId) return
      const targetDeviceId = findTargetDevice(value.executionDeviceId)
      if (!targetDeviceId || !isRoleAuthorizedOnDevice(accountScope, targetDeviceId, value)) return
      const scopedKey = `${targetDeviceId}:${rowKey(value)}`
      changes.set(scopedKey, { deviceId: targetDeviceId, value, mutation: ++mutation })
      const existing = rowsByDevice.get(targetDeviceId) ?? []
      rowsByDevice.set(targetDeviceId, [
        ...existing.filter(row => rowKey(row) !== rowKey(value)),
        value,
      ])
      publish()
    })
    const unsubscribePersonal = subscribePersonalStandIn(value => {
      if (!current() || value.userId !== userId) return
      const targetDeviceId = findTargetDevice(value.executionDeviceId)
      if (!targetDeviceId) return
      if (value.lifecycle?.status === 'stopping' || value.lifecycle?.status === 'stopped') {
        requests.set(targetDeviceId, (requests.get(targetDeviceId) ?? 0) + 1)
        if (rowsByDevice.delete(targetDeviceId)) publish()
        return
      }
      void loadDevice(targetDeviceId, true).catch(error => {
        if (current()) console.warn('[Wework] Failed to refresh Stand-in project state', error)
      })
    })
    const unsubscribeAccount = subscribePersonalAssistantAccount(account => {
      if (!current()) return
      void refreshAll(account).catch(error => {
        if (current()) console.warn('[Wework] Failed to refresh Stand-in account targets', error)
      })
    })
    void refreshAll().catch(error => {
      if (current()) console.warn('[Wework] Failed to load Stand-in settings', error)
    })
    return () => {
      epoch++
      triggerRefresh = undefined
      unsubscribe()
      unsubscribePersonal()
      unsubscribeAccount()
    }
  }
  return {
    getSnapshot: () => settings,
    subscribe(nextDevices: DeviceInfo[], listener: () => void) {
      const nextSignature = devicesSignature(nextDevices)
      const changed = nextSignature !== signature
      devices = nextDevices
      signature = nextSignature
      listeners.add(listener)
      if (listeners.size === 1) {
        disconnect = connect()
      } else if (changed && triggerRefresh) {
        void triggerRefresh().catch(error => {
          if (listeners.size > 0) console.warn('[Wework] Failed to refresh Stand-in targets', error)
        })
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          disconnect?.()
          disconnect = undefined
        }
      }
    },
  }
}

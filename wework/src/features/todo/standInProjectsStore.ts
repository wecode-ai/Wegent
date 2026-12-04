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
  configuredPrimary: string | undefined
  primaryDeviceId: string | undefined
  reachableDevices: Set<string>
  rolesByDevice: Map<string, Set<string>>
  definedRoleIds: Set<string>
  retiredRoleIds: Set<string>
}

interface ResolvedTargets {
  targets: string[]
  accountScope: AccountScope | null
  resolvedAccount: PersonalAssistantAccount | null | undefined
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

function collectReachableDevices(
  devices: DeviceInfo[],
  localDeviceId: string,
  account?: PersonalAssistantAccount
): Set<string> {
  const reachable = new Set<string>()
  const add = (deviceId: string) => {
    if (!deviceId) return
    if (account && getStandInAccountStopIntent(account, deviceId, devices)) return
    reachable.add(deviceId)
  }
  for (const device of devices) {
    if (device.status !== 'online' && device.status !== 'busy') continue
    add(device.device_type === 'local' && localDeviceId ? localDeviceId : device.device_id)
  }
  add(localDeviceId)
  return reachable
}

function resolveAccountScope(
  account: PersonalAssistantAccount,
  localDeviceId: string,
  devices: DeviceInfo[]
): AccountScope {
  const reachableDevices = collectReachableDevices(devices, localDeviceId, account)
  const configuredPrimary = configuredPrimaryStandInDevice(account)
  const rawPrimary = resolveReachableStandInDevice(configuredPrimary, localDeviceId, devices)
  const primaryDeviceId = rawPrimary && reachableDevices.has(rawPrimary) ? rawPrimary : undefined
  const retiredRoleIds = new Set(account.retiredRoleIds)
  const definedRoleIds = new Set(account.definitions.map(entry => entry.roleId))
  const rolesByDevice = new Map<string, Set<string>>()
  const grantRole = (deviceId: string, roleId: string) => {
    const roles = rolesByDevice.get(deviceId) ?? new Set<string>()
    roles.add(roleId)
    rolesByDevice.set(deviceId, roles)
  }
  for (const definition of account.definitions) {
    if (definition.roleId !== '@primary' && retiredRoleIds.has(definition.roleId)) continue
    const candidate =
      definition.bot.spec?.execution_policy?.environment_id?.trim() || configuredPrimary
    if (!candidate) {
      for (const deviceId of reachableDevices) grantRole(deviceId, definition.roleId)
      continue
    }
    const resolved = resolveReachableStandInDevice(candidate, localDeviceId, devices)
    if (!resolved || !reachableDevices.has(resolved)) continue
    grantRole(resolved, definition.roleId)
  }
  return {
    configuredPrimary,
    primaryDeviceId,
    reachableDevices,
    rolesByDevice,
    definedRoleIds,
    retiredRoleIds,
  }
}

function rowRunsOnDevice(
  row: StandInProjectSettings,
  deviceId: string,
  localDeviceId: string,
  devices: DeviceInfo[]
): boolean {
  const configured = row.executionDeviceId?.trim()
  if (!configured || configured === deviceId) return true
  return resolveReachableStandInDevice(configured, localDeviceId, devices) === deviceId
}

function isRoleAuthorizedOnDevice(
  scope: AccountScope | null,
  deviceId: string,
  row: StandInProjectSettings,
  localDeviceId: string,
  devices: DeviceInfo[]
): boolean {
  if (!rowRunsOnDevice(row, deviceId, localDeviceId, devices)) return false
  if (!scope) return true
  if (!scope.reachableDevices.has(deviceId)) return false
  const roleId = row.id ?? '@primary'
  if (roleId !== '@primary' && scope.retiredRoleIds.has(roleId)) return false
  if (roleId === '@primary') {
    return scope.configuredPrimary ? scope.primaryDeviceId === deviceId : true
  }
  if (scope.definedRoleIds.has(roleId)) {
    return scope.rolesByDevice.get(deviceId)?.has(roleId) ?? false
  }
  // Non-retired secondary roles absent from cloud definitions are device-owned,
  // matching executor's cloud_account_authorizes_role semantics.
  return true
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
  lastKnownAccount: PersonalAssistantAccount | null,
  accountOverride?: PersonalAssistantAccount
): Promise<ResolvedTargets> {
  if (userId === LOCAL_USER.id) {
    return {
      targets: localDeviceId ? [localDeviceId] : [],
      accountScope: null,
      resolvedAccount: undefined,
    }
  }
  if (services.personalAssistantAccountApi) {
    try {
      const account =
        accountOverride !== undefined
          ? accountOverride
          : await services.personalAssistantAccountApi.get()
      if (!account) return { targets: [], accountScope: null, resolvedAccount: null }
      const accountScope = resolveAccountScope(account, localDeviceId, devices)
      return {
        targets: [...accountScope.reachableDevices],
        accountScope,
        resolvedAccount: account,
      }
    } catch {
      const targets = await resolveFallbackLocalTarget(services, localDeviceId, userId)
      if (!lastKnownAccount) {
        return { targets, accountScope: null, resolvedAccount: undefined }
      }
      const baseScope = resolveAccountScope(lastKnownAccount, localDeviceId, devices)
      const fallbackTargets = targets.filter(deviceId => baseScope.reachableDevices.has(deviceId))
      const reachableDevices = new Set(fallbackTargets)
      const rolesByDevice = new Map<string, Set<string>>()
      for (const deviceId of fallbackTargets) {
        const roles = baseScope.rolesByDevice.get(deviceId)
        if (roles) rolesByDevice.set(deviceId, new Set(roles))
      }
      return {
        targets: fallbackTargets,
        accountScope: {
          ...baseScope,
          primaryDeviceId:
            baseScope.primaryDeviceId && reachableDevices.has(baseScope.primaryDeviceId)
              ? baseScope.primaryDeviceId
              : undefined,
          reachableDevices,
          rolesByDevice,
        },
        // Keep lastKnownAccount intact so transient fallback never degrades cached authority.
        resolvedAccount: undefined,
      }
    }
  }
  return {
    targets: [...collectReachableDevices(devices, localDeviceId)],
    accountScope: null,
    resolvedAccount: undefined,
  }
}

/** Device responses merge only saves made since that read began. */
export function createStandInProjectsStore(services: WorkbenchServices, userId: number) {
  let settings: StandInProjectSettings[] = []
  const rowsByDevice = new Map<string, StandInProjectSettings[]>()
  let lastKnownAccount: PersonalAssistantAccount | null = null
  let pendingPublishedAccount: PersonalAssistantAccount | undefined
  let accountPublicationEpoch = 0
  const stoppedDevices = new Set<string>()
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
    let accountScope: AccountScope | null = lastKnownAccount
      ? resolveAccountScope(lastKnownAccount, localDeviceId, devices)
      : null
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
    const pruneOfflineRemoteDevices = () => {
      const onlineCatalog = collectReachableDevices(devices, localDeviceId)
      let removed = false
      for (const deviceId of [...rowsByDevice.keys()]) {
        if (deviceId === localDeviceId) continue
        if (onlineCatalog.has(deviceId)) continue
        const matched = devices.find(device => getWorkbenchDeviceIds(device).includes(deviceId))
        if (matched?.device_type === 'local') continue
        requests.set(deviceId, (requests.get(deviceId) ?? 0) + 1)
        activeTargets.delete(deviceId)
        rowsByDevice.delete(deviceId)
        removed = true
      }
      if (removed) publish()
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
        !activeTargets.has(deviceId) ||
        stoppedDevices.has(deviceId)
      )
        return
      const authorized = rows.filter(row =>
        isRoleAuthorizedOnDevice(accountScope, deviceId, row, localDeviceId, devices)
      )
      const changed = [...changes.values()].filter(
        change =>
          change.mutation > startedAt &&
          change.deviceId === deviceId &&
          isRoleAuthorizedOnDevice(accountScope, deviceId, change.value, localDeviceId, devices)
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
      const observedEpoch = accountPublicationEpoch
      const initialOverride = accountOverride ?? pendingPublishedAccount
      pruneOfflineRemoteDevices()
      const identity = await services.getLocalRuntimeSidebarIdentity?.()
      if (!current() || revision !== refreshRevision) return
      localDeviceId = identity?.deviceId ?? ''
      pruneOfflineRemoteDevices()
      const effectiveOverride =
        accountPublicationEpoch !== observedEpoch
          ? (pendingPublishedAccount ?? lastKnownAccount ?? undefined)
          : initialOverride
      const resolved = await resolveStandInProjectTargets(
        services,
        devices,
        localDeviceId,
        userId,
        lastKnownAccount,
        effectiveOverride
      )
      if (!current() || revision !== refreshRevision) return
      const nextTargets = new Set(resolved.targets.filter(id => !stoppedDevices.has(id)))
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
      if (resolved.resolvedAccount !== undefined) {
        lastKnownAccount = resolved.resolvedAccount
      }
      if (effectiveOverride !== undefined && pendingPublishedAccount === effectiveOverride) {
        pendingPublishedAccount = undefined
      }
      for (const [deviceId, rows] of [...rowsByDevice.entries()]) {
        const authorized = rows.filter(row =>
          isRoleAuthorizedOnDevice(accountScope, deviceId, row, localDeviceId, devices)
        )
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
      if (
        !targetDeviceId ||
        stoppedDevices.has(targetDeviceId) ||
        !isRoleAuthorizedOnDevice(accountScope, targetDeviceId, value, localDeviceId, devices)
      )
        return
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
      const resolvedDevice =
        findTargetDevice(value.executionDeviceId) ??
        resolveReachableStandInDevice(value.executionDeviceId, localDeviceId, devices)
      if (!resolvedDevice) return
      if (value.lifecycle?.status === 'stopping' || value.lifecycle?.status === 'stopped') {
        stoppedDevices.add(resolvedDevice)
        activeTargets.delete(resolvedDevice)
        requests.set(resolvedDevice, (requests.get(resolvedDevice) ?? 0) + 1)
        if (rowsByDevice.delete(resolvedDevice)) publish()
        return
      }
      const wasStopped = stoppedDevices.delete(resolvedDevice)
      if (wasStopped && (!accountScope || accountScope.reachableDevices.has(resolvedDevice))) {
        activeTargets.add(resolvedDevice)
      }
      if (!activeTargets.has(resolvedDevice)) return
      void loadDevice(resolvedDevice, true).catch(error => {
        if (current()) console.warn('[Wework] Failed to refresh Stand-in project state', error)
      })
    })
    const unsubscribeAccount = subscribePersonalAssistantAccount((account, source) => {
      if (!current()) return
      if (source !== undefined && source !== services.personalAssistantAccountApi) return
      lastKnownAccount = account
      pendingPublishedAccount = account
      accountPublicationEpoch++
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

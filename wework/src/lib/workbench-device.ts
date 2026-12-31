import {
  AmbiguousExecutorIdentityError,
  createWorkbenchDeviceResolver,
  getWorkbenchDeviceIds,
  mergeDeviceLists,
  type WorkbenchDeviceResolver as SharedWorkbenchDeviceResolver,
} from '@wegent/chat-core/runtime-device-identity'
import type { RegisteredDeviceNames } from '@/types/devices'
import { getLocalRuntimeSourceIdentity } from './local-runtime-sidebar-identity'
import {
  isCloudDevice,
  isRemoteDevice,
  isRemoteTaskDevice,
  isUsableDevice,
  isWeWorkCompatibleDevice,
} from './device-capabilities'
import type {
  DeviceInfo,
  ProjectWithTasks,
  RuntimeWorkListResponse,
  RuntimeTaskAddress,
} from '@/types/api'

export {
  AmbiguousExecutorIdentityError,
  createWorkbenchDeviceResolver,
  getWorkbenchDeviceIds,
  mergeDeviceLists,
  workbenchDevicesShareRuntimeIdentity,
} from '@wegent/chat-core/runtime-device-identity'
export type WorkbenchDeviceResolver = SharedWorkbenchDeviceResolver<DeviceInfo>

type DeviceIndex = ReadonlyMap<string, number | null>
interface CachedDeviceLookup {
  resolver: WorkbenchDeviceResolver
  hasLocalDevice: boolean
}
const deviceAliasIndexes = new WeakMap<DeviceInfo[], DeviceIndex>()

export interface WorkbenchDeviceSummary {
  readonly hasOtherDevices: boolean
  readonly onlineCount: number
  readonly onlineOtherDeviceCount: number
  readonly onlineCloudDeviceCount: number
  readonly preferredCloudDeviceId?: string
}

interface DeviceActions {
  targets: Set<string>
  summary: WorkbenchDeviceSummary
}
const actionsByList = new WeakMap<DeviceInfo[], DeviceActions>()

function canStartStandaloneTask(device: DeviceInfo) {
  return (
    (device.device_type === 'local' || isRemoteTaskDevice(device)) &&
    isUsableDevice(device) &&
    isWeWorkCompatibleDevice(device)
  )
}

// Collect task eligibility and device navigation in the same inventory pass.
function collectDeviceActions(previous?: DeviceActions) {
  let targets = previous?.targets ?? new Set<string>()
  let hasOtherDevices = false
  let onlineCount = 0
  let onlineOtherDeviceCount = 0
  let onlineCloudDeviceCount = 0
  let preferred: DeviceInfo | undefined

  function add(device: DeviceInfo, original?: DeviceInfo) {
    const wasEligible = previous?.targets.has(device.device_id) ?? false
    const eligible = original === device ? wasEligible : canStartStandaloneTask(device)
    if (eligible !== wasEligible) {
      // Preserve row grouping for busy/idle transitions and name updates.
      if (targets === previous?.targets) targets = new Set(targets)
      if (eligible) targets.add(device.device_id)
      else targets.delete(device.device_id)
    }

    // Keep device navigation available even when all other hosts are offline.
    const otherDevice = device.device_type !== 'local'
    hasOtherDevices ||= otherDevice
    // Both device counts include busy hosts. The connection dialog counts idle cloud hosts.
    if (!isUsableDevice(device)) return
    onlineCount++
    if (otherDevice) onlineOtherDeviceCount++
    if (!isCloudDevice(device) && !isRemoteDevice(device)) return
    if (device.status === 'online') onlineCloudDeviceCount++
    if (!eligible) return
    if (
      !preferred ||
      (device.status === 'online' && preferred.status === 'busy') ||
      (device.status === preferred.status &&
        (device.name || device.device_id).localeCompare(preferred.name || preferred.device_id) < 0)
    ) {
      preferred = device
    }
  }

  function finish(): DeviceActions {
    return {
      targets,
      summary: {
        hasOtherDevices,
        onlineCount,
        onlineOtherDeviceCount,
        onlineCloudDeviceCount,
        preferredCloudDeviceId: preferred?.device_id,
      },
    }
  }
  return { add, finish }
}

function deviceActions(devices: DeviceInfo[]) {
  const cached = actionsByList.get(devices)
  if (cached) return cached
  const index = collectDeviceActions()
  for (const device of devices) index.add(device)
  const result = index.finish()
  actionsByList.set(devices, result)
  return result
}

export function standaloneTaskTargets(devices: DeviceInfo[]): ReadonlySet<string> {
  return deviceActions(devices).targets
}

export function workbenchDeviceSummary(devices: DeviceInfo[]) {
  return deviceActions(devices).summary
}

const registrationIndexes = new WeakMap<DeviceInfo[], DeviceIndex>()
const deletedDeviceIdsByList = new WeakMap<readonly DeviceInfo[], readonly string[]>()
const registeredNamesByList = new WeakMap<readonly DeviceInfo[], RegisteredDeviceNames>()
const noRegisteredNames: RegisteredDeviceNames = new Map()
const deviceLookups = new WeakMap<DeviceInfo[], CachedDeviceLookup>()

function getCachedDeviceLookup(devices: DeviceInfo[]): CachedDeviceLookup {
  const existing = deviceLookups.get(devices)
  if (existing) return existing
  const lookup: CachedDeviceLookup = {
    resolver: createWorkbenchDeviceResolver(devices),
    hasLocalDevice: devices.some(item => item.device_type === 'local'),
  }
  deviceLookups.set(devices, lookup)
  return lookup
}

function indexDevice(index: Map<string, number | null>, key: string, position: number) {
  const previous = index.get(key)
  index.set(key, previous === undefined || previous === position ? position : null)
}

/** Fixed policies identify a registration, never a runtime alias. */
export function getRegisteredWorkbenchDevice(devices: DeviceInfo[], id: string) {
  let index = registrationIndexes.get(devices)
  if (!index) {
    const positions = new Map<string, number | null>()
    const register = (id: number | undefined, position: number) => {
      if (id !== undefined && id > 0 && Number.isSafeInteger(id)) {
        indexDevice(positions, String(id), position)
      }
    }
    devices.forEach((device, position) => {
      register(device.id, position)
      // The preferred local executor has id 0 even when its App route is registered.
      for (const route of device.runtime_routes ?? []) register(route.record_id, position)
    })
    registrationIndexes.set(devices, positions)
    index = positions
  }
  const position = index.get(id)
  return position == null ? undefined : devices[position]
}

/** Keep registration metadata independent of which devices can accept tasks. */
export function indexRegisteredDeviceNames(
  registrations: DeviceInfo[],
  localAliases: ReadonlySet<string>,
  previous: RegisteredDeviceNames
): RegisteredDeviceNames {
  const names = new Map<string, string | null>()
  let unchanged = true
  for (const [id, position] of getWorkbenchDeviceAliasIndex(registrations)) {
    // A peer can share a local alias but still have its own registered route.
    if (localAliases.has(id)) continue
    const name = position == null ? null : registrations[position].name?.trim() || null
    names.set(id, name)
    if (previous.get(id) !== name) unchanged = false
  }
  return unchanged && previous.size === names.size ? previous : names
}

export function attachRegisteredDeviceNames(devices: DeviceInfo[], names: RegisteredDeviceNames) {
  if (names.size) registeredNamesByList.set(devices, names)
}

export function readRegisteredDeviceNames(devices: readonly DeviceInfo[]): RegisteredDeviceNames {
  return registeredNamesByList.get(devices) ?? noRegisteredNames
}

export function attachDeletedDeviceIds<T extends DeviceInfo[]>(
  devices: T,
  deletedDeviceIds: readonly string[] | undefined,
  excludedDevices?: readonly DeviceInfo[]
): T {
  if (!deletedDeviceIds || deletedDeviceIds.length === 0) return devices
  const excluded = new Set<string>()
  for (const device of devices) {
    for (const id of getWorkbenchDeviceIds(device)) excluded.add(id)
  }
  if (excludedDevices) {
    for (const device of excludedDevices) {
      for (const id of getWorkbenchDeviceIds(device)) excluded.add(id)
    }
  }
  const normalized = new Set<string>()
  for (const rawId of deletedDeviceIds) {
    const trimmed = rawId?.trim()
    if (trimmed && !excluded.has(trimmed)) normalized.add(trimmed)
  }
  if (normalized.size === 0) return devices
  const sorted = [...normalized].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  deletedDeviceIdsByList.set(devices, sorted)
  return devices
}

export function readDeletedDeviceIds(devices: readonly DeviceInfo[]): readonly string[] {
  const fromMap = deletedDeviceIdsByList.get(devices)
  if (fromMap) return fromMap
  const inline = (devices as { deletedDeviceIds?: readonly string[] }).deletedDeviceIds
  if (!Array.isArray(inline) || inline.length === 0) return []
  return inline
}

export function getWorkbenchDeviceAliasIndex(devices: DeviceInfo[]) {
  const existing = deviceAliasIndexes.get(devices)
  if (existing) return existing

  const index = new Map<string, number | null>()
  devices.forEach((device, position) => {
    for (const alias of getWorkbenchDeviceIds(device)) {
      indexDevice(index, alias, position)
    }
  })
  deviceAliasIndexes.set(devices, index)
  return index
}

// Slot updates share a revision without retaining the previous inventory.
// Compare environment fields lazily only across different revisions.
type EnvironmentRevision = { key?: string }
const environmentRevisions = new WeakMap<DeviceInfo[], EnvironmentRevision>()

function environmentRevision(devices: DeviceInfo[]): EnvironmentRevision {
  let revision = environmentRevisions.get(devices)
  if (!revision) {
    revision = {}
    environmentRevisions.set(devices, revision)
  }
  return revision
}

function environmentDeviceKey(devices: DeviceInfo[], revision: EnvironmentRevision) {
  if (revision.key !== undefined) return revision.key
  const key = JSON.stringify(
    devices.map(device => [
      device.device_id,
      device.device_type,
      device.execution_target_id,
      device.app_device_id,
      device.runtime_instance_id,
      device.socket_device_id,
      device.is_default,
      device.status,
      device.runtime_routes,
      device.runtime_features,
    ])
  )
  revision.key = key
  return key
}

export function sameEnvironmentDevices(previous: DeviceInfo[], next: DeviceInfo[]) {
  if (previous === next) return true
  const before = environmentRevision(previous)
  const after = environmentRevision(next)
  return (
    before === after || environmentDeviceKey(previous, before) === environmentDeviceKey(next, after)
  )
}

/** For metadata-only updates that preserve every device's identity and list position. */
export function mapWorkbenchDeviceMetadata(
  devices: DeviceInfo[],
  update: (device: DeviceInfo) => DeviceInfo,
  change: 'status' | 'slots' = 'status'
) {
  const actions = actionsByList.get(devices)
  const indexUpdate = actions && change === 'status' ? collectDeviceActions(actions) : undefined
  const next = devices.map(device => {
    const updated = update(device)
    indexUpdate?.add(updated, device)
    return updated
  })
  if (change === 'slots') environmentRevisions.set(next, environmentRevision(devices))
  if (actions) actionsByList.set(next, indexUpdate?.finish() ?? actions)
  const index = deviceAliasIndexes.get(devices)
  if (index) deviceAliasIndexes.set(next, index)
  const registrations = registrationIndexes.get(devices)
  if (registrations) registrationIndexes.set(next, registrations)
  const deleted = deletedDeviceIdsByList.get(devices)
  if (deleted) deletedDeviceIdsByList.set(next, deleted)
  const registered = registeredNamesByList.get(devices)
  if (registered) registeredNamesByList.set(next, registered)
  return next
}

/** Logical alias used by CLI open and local IPC routing before the real executor id is known. */
export const LOCAL_WORKBENCH_DEVICE_ALIAS = 'local-device'
export const LOCAL_EXECUTOR_PLACEHOLDER = 'Local Executor'

export function getProjectDeviceId(project: ProjectWithTasks | null | undefined) {
  return project?.config?.execution?.deviceId ?? project?.config?.device_id
}

export function getActiveWorkbenchDeviceId({
  currentProject,
  standaloneDeviceId,
}: {
  currentProject: ProjectWithTasks | null
  standaloneDeviceId?: string | null
}) {
  const projectDeviceId = getProjectDeviceId(currentProject)
  return projectDeviceId ?? (!currentProject ? (standaloneDeviceId ?? undefined) : undefined)
}

export function isLocalWorkbenchDeviceAlias(deviceId: string | null | undefined): boolean {
  return deviceId?.trim() === LOCAL_WORKBENCH_DEVICE_ALIAS
}

/**
 * Resolve a device id for UI/state use. The CLI open path always starts with the
 * `local-device` alias, but the local executor reports a concrete device id such as
 * `device-...`. Matching that concrete id is required for online checks and send.
 */
export function resolveLocalWorkbenchDeviceId(
  devices: DeviceInfo[],
  deviceId: string | null | undefined
): string | null {
  const normalized = deviceId?.trim()
  if (!normalized) return null

  if (devices.some(device => device.device_id === normalized)) {
    return normalized
  }

  if (!isLocalWorkbenchDeviceAlias(normalized)) {
    return normalized
  }

  const localDevices = devices.filter(device => device.device_type === 'local')
  const onlineLocal =
    localDevices.find(device => device.status === 'online' || device.status === 'busy') ??
    localDevices[0]
  if (onlineLocal) return onlineLocal.device_id

  const defaultDevice = devices.find(device => device.is_default)
  return defaultDevice?.device_id ?? normalized
}

/** Resolve the current native IPC address only when its source proves the runtime. */
export function findNativeLocalWorkbenchDevice(
  devices: DeviceInfo[],
  deviceId: string | null | undefined
) {
  if (!deviceId) return null

  const normalized = deviceId.trim()
  const nativeLocalDevices = devices.filter(device => {
    const identity = getLocalRuntimeSourceIdentity(device)
    return (
      device.device_type === 'local' &&
      identity?.provenance === 'local-ipc' &&
      identity.deviceId === normalized &&
      device.device_id === identity.deviceId &&
      Boolean(identity.runtimeInstanceId) &&
      device.runtime_instance_id === identity.runtimeInstanceId
    )
  })
  return nativeLocalDevices.length === 1 ? nativeLocalDevices[0] : null
}

export function findWorkbenchDevice(devices: DeviceInfo[], deviceId: string | null | undefined) {
  if (!deviceId) return null

  let resolved: DeviceInfo | null
  try {
    resolved = getCachedDeviceLookup(devices).resolver.resolve(deviceId.trim())
  } catch (error) {
    // Ambiguous addresses are unavailable in the UI; writes keep the strict resolver.
    if (error instanceof AmbiguousExecutorIdentityError) return null
    throw error
  }
  if (resolved) return resolved

  if (!isLocalWorkbenchDeviceAlias(deviceId)) return null

  const resolvedId = resolveLocalWorkbenchDeviceId(devices, deviceId)
  if (!resolvedId || resolvedId === deviceId) return null
  return devices.find(device => device.device_id === resolvedId) ?? null
}

export function resolveWorkbenchDeviceId(
  devices: DeviceInfo[],
  deviceId: string | null | undefined
): string | null {
  const normalized = deviceId?.trim()
  if (!normalized) return null
  return findWorkbenchDevice(devices, normalized)?.device_id ?? normalized
}

export function isWorkbenchDeviceOnline(device: DeviceInfo | null) {
  return Boolean(device && (device.status === 'online' || device.status === 'busy'))
}

export function getWorkbenchDeviceDisplayName(
  device: DeviceInfo | null,
  deviceId: string | null | undefined,
  currentDeviceLabel?: string
) {
  if (currentDeviceLabel && device && isLocalExecutor(device)) {
    const registeredName = device.runtime_routes?.find(
      route => route.device_type === 'app' && route.name?.trim()
    )?.name
    return (
      registeredName?.trim() ||
      (device.name === LOCAL_EXECUTOR_PLACEHOLDER ? currentDeviceLabel : device.name)
    )
  }
  return device?.name || deviceId || ''
}

function isLocalExecutor(device: DeviceInfo): boolean {
  return device.id === 0 && device.device_type === 'local'
}

export function workbenchDeviceMatchesId(device: DeviceInfo, deviceId: string): boolean {
  const normalizedDeviceId = deviceId.trim()
  if (!normalizedDeviceId) return false

  return getWorkbenchDeviceIds(device).includes(normalizedDeviceId)
}

export function getUnambiguousWorkbenchDeviceAliases(devices: DeviceInfo[]): Map<string, string> {
  const candidates = new Map<string, Set<string>>()
  for (const device of mergeDeviceLists(devices, [])) {
    const canonicalDeviceId = device.device_id.trim()
    if (!canonicalDeviceId) continue
    for (const alias of getWorkbenchDeviceIds(device)) {
      const matches = candidates.get(alias) ?? new Set<string>()
      matches.add(canonicalDeviceId)
      candidates.set(alias, matches)
    }
  }
  return new Map(
    [...candidates].map(([alias, matches]) => [alias, matches.size === 1 ? [...matches][0] : alias])
  )
}

// Most events already carry a canonical id. Only alias chains need cycle detection.
export function resolveWorkbenchDeviceAlias(
  aliases: ReadonlyMap<string, string>,
  deviceId: string
) {
  let current = deviceId
  let visited: Set<string> | undefined
  for (;;) {
    const next = aliases.get(current)
    if (!next || next === current || visited?.has(current)) return current
    visited ??= new Set<string>()
    visited.add(current)
    current = next
  }
}

export function getWorkbenchDeviceNamesById(
  devices: DeviceInfo[]
): Readonly<Record<string, string>> {
  const names: Record<string, string> = {}
  for (const device of devices) {
    const name = device.name.trim()
    if (!name) continue
    for (const deviceId of getWorkbenchDeviceIds(device)) names[deviceId] = name
  }
  return names
}

export function getRuntimeWorkDeviceNamesById(
  runtimeWork: RuntimeWorkListResponse | null | undefined
): Readonly<Record<string, string>> {
  const names: Record<string, string> = {}
  const workspaces = [
    ...(runtimeWork?.projects ?? []).flatMap(item => item.deviceWorkspaces),
    ...(runtimeWork?.chats ?? []),
  ]
  for (const workspace of workspaces) {
    const name = workspace.deviceName?.trim()
    if (name) names[workspace.deviceId] = name
  }
  return names
}

export function getIssueExecutionDeviceNames(
  devices: readonly DeviceInfo[],
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  currentDeviceLabel: string
): Readonly<Record<string, string>> {
  const names = { ...getRuntimeWorkDeviceNamesById(runtimeWork) }
  for (const device of devices) {
    const name = getWorkbenchDeviceDisplayName(device, null, currentDeviceLabel)
    if (!name) continue
    const local = isLocalExecutor(device)
    for (const id of getWorkbenchDeviceIds(device)) {
      if (!names[id] || (local && names[id] === LOCAL_EXECUTOR_PLACEHOLDER)) names[id] = name
    }
  }
  return names
}

function extractNetworkHost(value?: string | null): string | null {
  const normalized = value?.trim()
  if (!normalized) return null

  const bracketMatch = normalized.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketMatch?.[1]) return bracketMatch[1]

  const colonParts = normalized.split(':')
  if (colonParts.length === 2 && /^\d+$/.test(colonParts[1])) {
    return colonParts[0] || null
  }
  return normalized
}

export function getWorkbenchDeviceUnavailableDisplayName(device: DeviceInfo | null): string {
  if (device?.device_type === 'remote' && device.name?.trim()) return device.name.trim()
  return (
    extractNetworkHost(device?.client_ip) ?? extractNetworkHost(device?.runtime_transfer_host) ?? ''
  )
}

export function getExecutorOfflineDeviceId(error?: string | null): string | null {
  const prefix = 'executor-offline:'
  if (!error?.startsWith(prefix)) return null
  const deviceId = error.slice(prefix.length).trim()
  return deviceId || null
}

/**
 * Resolve the canonical remote/cloud device id whose runner model catalog should back a
 * conversation or draft composer, or `null` when the local machine's catalog applies.
 */
export function resolveRemoteModelDeviceId(
  devices: DeviceInfo[],
  rawDeviceId?: string | null
): string | null {
  const trimmed = rawDeviceId?.trim()
  if (!trimmed || trimmed === LOCAL_WORKBENCH_DEVICE_ALIAS) return null
  const device = findWorkbenchDevice(devices, trimmed)
  if (device) {
    return isRemoteTaskDevice(device) ? device.device_id : null
  }
  return devices.length > 0 ? trimmed : null
}

/** Compare task owners only through an exact address or unambiguous discovery proof. */
export function runtimeTasksShareOwner(
  previous: RuntimeTaskAddress | null | undefined,
  current: RuntimeTaskAddress | null | undefined,
  devices: DeviceInfo[]
): boolean {
  if (!previous || !current || previous.taskId !== current.taskId) return false
  if (previous.deviceId === current.deviceId) return true
  const before = findWorkbenchDevice(devices, previous.deviceId)
  const after = findWorkbenchDevice(devices, current.deviceId)
  return Boolean(before && after && before.device_id === after.device_id)
}

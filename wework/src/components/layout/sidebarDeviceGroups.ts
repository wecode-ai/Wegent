import { singleWorkspaceRows } from '@/features/workbench/pinSnapshot'
import { getLocalRuntimeSourceIdentity } from '@/lib/local-runtime-sidebar-identity'
import type { RuntimeDeviceWorkspace } from '@/types/api'
import type { RuntimeSidebarDelegationGroup } from './runtimeSidebarDelegationTree'
import { getRuntimeProjectLocalOwnerIdentity } from '@/lib/runtime-project-identity'
import { getRuntimeProjectOwner } from '@/lib/runtime-project-state'
import {
  LOCAL_WORKBENCH_DEVICE_ALIAS,
  getProjectDeviceId,
  getWorkbenchDeviceAliasIndex,
  isLocalWorkbenchDeviceAlias,
} from '@/lib/workbench-device'
import type { DeviceInfo, ProjectWithTasks, RuntimeProjectWork } from '@/types/api'
import type { RegisteredDeviceNames } from '@/types/devices'

export interface SidebarProject {
  project: ProjectWithTasks
  runtimeProjectWork?: RuntimeProjectWork
}

interface DeviceLocation {
  position: number
  deviceId: string
  local: boolean
}

type DeviceIndex = (address: string) => DeviceLocation | undefined
const indexes = new WeakMap<ReturnType<typeof getWorkbenchDeviceAliasIndex>, DeviceIndex>()

// Device metadata changes independently of addresses. Keep only identity and
// position here so rows always read the current name and connection status.
export function getSidebarDeviceIndex(devices: DeviceInfo[]): DeviceIndex {
  const aliases = getWorkbenchDeviceAliasIndex(devices)
  const cached = indexes.get(aliases)
  if (cached) return cached
  const locations = devices.map((device, position) => ({
    position,
    deviceId: device.device_id,
    local: device.device_type === 'local',
  }))
  const local = locations.find(location => location.local)
  const resolve = (address: string) => {
    if (isLocalWorkbenchDeviceAlias(address)) return local
    const position = aliases.get(address)
    return position == null ? undefined : locations[position]
  }
  indexes.set(aliases, resolve)
  return resolve
}

export function isRuntimeWorkspaceOffline(
  workspace: RuntimeDeviceWorkspace,
  devices: DeviceInfo[]
): boolean {
  const location = getSidebarDeviceIndex(devices)(workspace.deviceId)
  const device = location && devices[location.position]
  return (device ? device.status : workspace.deviceStatus) === 'offline'
}

export interface SidebarDeviceGroup<T> {
  deviceId: string
  cachedName?: string
  local: boolean
  items: T[]
  after: T | null
}

export function groupSidebarProjects(items: SidebarProject[], resolve: DeviceIndex) {
  const groups = groupByDevice(
    items,
    resolve,
    item => {
      const work = item.runtimeProjectWork
      const owner = work
        ? getRuntimeProjectOwner(work).deviceId
        : (getProjectDeviceId(item.project) ?? '')
      return {
        owner,
        workspace: work?.deviceWorkspaces[0],
      }
    },
    ({ runtimeProjectWork: work }, owner) =>
      Boolean(work && getRuntimeProjectLocalOwnerIdentity(work, owner))
  )
  return orderSidebarGroups(groups)
}

export function indexSidebarTasks(
  items: RuntimeSidebarDelegationGroup[],
  resolve: DeviceIndex,
  hasLocalSessions: boolean
) {
  const single = items.length > 0 && singleWorkspaceRows.has(items)
  const groups = groupByDevice(
    single ? [items[0]] : items,
    resolve,
    ({ parent: { workspace } }) => ({
      owner: workspace.deviceId,
      workspace,
    }),
    ({ parent: { workspace } }, owner) =>
      getLocalRuntimeSourceIdentity(workspace)?.deviceId === owner,
    hasLocalSessions
  )
  if (single) {
    for (const group of groups.values()) if (group.items.length) group.items = items
  }
  return groups
}

function groupByDevice<T>(
  items: T[],
  resolve: DeviceIndex,
  location: (item: T) => { owner: string; workspace?: RuntimeDeviceWorkspace },
  isLocalSource: (item: T, owner: string) => boolean,
  hasLocalSessions = false
) {
  const groups = new Map<string, SidebarDeviceGroup<T>>()
  function ensureGroup(owner: string, item?: T) {
    const device = resolve(owner)
    const deviceId = device?.deviceId ?? owner
    let group = groups.get(deviceId)
    if (!group) {
      group = {
        deviceId,
        local: device?.local ?? isLocalWorkbenchDeviceAlias(owner),
        items: [],
        after: null,
      }
      groups.set(deviceId, group)
    }
    if (!device && !group.local && item !== undefined && isLocalSource(item, owner))
      group.local = true
    return group
  }
  let hasLocalGroup = false
  for (const [index, item] of items.entries()) {
    const { owner, workspace } = location(item)
    const group = ensureGroup(owner, item)
    hasLocalGroup ||= group.local
    group.cachedName ??= cachedOwnerName(workspace, group.deviceId, resolve)
    group.items.push(item)
    // Only globally ordered lists use the next item as a drop anchor.
    group.after = items[index + 1] ?? null
  }
  if (hasLocalSessions && !hasLocalGroup) ensureGroup(LOCAL_WORKBENCH_DEVICE_ALIAS)
  return groups
}

export function orderSidebarGroups<T>(
  groups: ReadonlyMap<string, SidebarDeviceGroup<T>>,
  targets?: ReadonlySet<string>,
  resolve?: DeviceIndex
) {
  const ordered = [...groups.values()]
  targets?.forEach(deviceId => {
    if (!groups.has(deviceId))
      ordered.push({ deviceId, local: Boolean(resolve?.(deviceId)?.local), items: [], after: null })
  })
  // Discovery can supply a runtime identity later. Keep the same address-based
  // order and row keys as the cached catalog when that happens.
  return ordered.sort(
    (a, b) =>
      Number(b.local) - Number(a.local) ||
      (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0)
  )
}

function cachedOwnerName(
  workspace: RuntimeDeviceWorkspace | undefined,
  owner: string,
  resolve: DeviceIndex
) {
  if (!workspace?.deviceName) return
  const name = workspace.deviceName.trim()
  const executor = workspace.deviceId.trim()
  if (!name || !executor || name === executor || name === workspace.remoteHostId?.trim()) return
  // A project's reference host can differ from the executor that supplied the name.
  return (resolve(executor)?.deviceId ?? executor) === owner ? name : undefined
}

export function labelSidebarDeviceGroups(
  groups: SidebarDeviceGroup<unknown>[],
  devices: DeviceInfo[],
  registeredDeviceNames: RegisteredDeviceNames | undefined,
  labelsByKind: { local: string; other: string; unknown: string }
) {
  const resolve = getSidebarDeviceIndex(devices)
  const counts = new Map<string, number>()
  const labels = groups.map(({ deviceId, cachedName, local: isLocal }) => {
    const location = resolve(deviceId)
    const device = location && devices[location.position]
    const registered = registeredDeviceNames?.get(deviceId)
    const name = isLocal
      ? labelsByKind.local
      : device?.name?.trim() ||
        (registered === undefined ? cachedName : registered) ||
        (deviceId ? labelsByKind.unknown : labelsByKind.other)
    const ordinal = (counts.get(name) ?? 0) + 1
    counts.set(name, ordinal)
    return { name, ordinal }
  })
  return labels.map(({ name, ordinal }) => ({
    name,
    suffix: counts.get(name) === 1 ? '' : String(ordinal),
  }))
}

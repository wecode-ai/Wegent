import { getRuntimeProjectLocalOwnerIdentity } from '@/lib/runtime-project-identity'
import { getRuntimeProjectOwner } from '@/lib/runtime-project-state'
import {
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

export interface SidebarProjectGroup {
  deviceId: string
  cachedName?: string
  local: boolean
  items: SidebarProject[]
  after: SidebarProject | null
}

// Partition the saved sequence without changing it. A local sidebar entry can
// refer to a project owned by a different device.
export function groupSidebarProjects(items: SidebarProject[], resolve: DeviceIndex) {
  const groups = new Map<string, SidebarProjectGroup>()
  for (const [index, item] of items.entries()) {
    const work = item.runtimeProjectWork
    const owner = work
      ? getRuntimeProjectOwner(work).deviceId
      : (getProjectDeviceId(item.project) ?? '')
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
    // Local IPC can deliver the catalog before device discovery finishes.
    if (!device && !group.local && work && getRuntimeProjectLocalOwnerIdentity(work, owner)) {
      group.local = true
    }
    group.cachedName ??= cachedOwnerName(work, deviceId, resolve)
    group.items.push(item)
    // Dropping after the last visible item should stop before the next device's project.
    group.after = items[index + 1] ?? null
  }
  // Discovery can supply a runtime identity later. Keep the same address-based
  // order and row keys as the cached catalog when that happens.
  return [...groups.values()].sort(
    (a, b) =>
      Number(b.local) - Number(a.local) ||
      (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0)
  )
}

function cachedOwnerName(
  work: RuntimeProjectWork | undefined,
  owner: string,
  resolve: DeviceIndex
) {
  const workspace = work?.deviceWorkspaces[0]
  if (!workspace?.deviceName) return
  const name = workspace.deviceName.trim()
  const executor = workspace.deviceId.trim()
  if (!name || !executor || name === executor || name === workspace.remoteHostId?.trim()) return
  // A project's reference host can differ from the executor that supplied the name.
  return (resolve(executor)?.deviceId ?? executor) === owner ? name : undefined
}

export function labelSidebarProjectGroups(
  groups: SidebarProjectGroup[],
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

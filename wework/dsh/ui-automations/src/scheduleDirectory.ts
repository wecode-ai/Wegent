import {
  getWorkbenchDeviceAliasIndex,
  getWorkbenchDeviceDisplayName,
  isLocalWorkbenchDeviceAlias,
  workbenchDevicesShareRuntimeIdentity,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { Automation, AutomationAddress } from '@/types/automation'
import { scheduleOwnerKey, type ScheduleDirectory, type ScheduleOwner } from './contract'

export interface ScheduleGroup {
  key: string
  name: string
  items: Automation[]
}

export function sameSchedule(a: AutomationAddress | null | undefined, b: AutomationAddress) {
  return a?.id === b.id && a.sourceDeviceId === b.sourceDeviceId
}

export function scheduleItemKey(item: AutomationAddress) {
  return JSON.stringify([item.sourceDeviceId, item.id])
}

const catalogs = new WeakMap<ScheduleDirectory, ReturnType<typeof indexSchedules>>()

// Device metadata changes preserve aliases and row positions. Read names at display time.
export function getScheduleCatalog(
  directory: ScheduleDirectory,
  items: Automation[],
  devices: DeviceInfo[],
  customTaskLabel: string
) {
  const aliases = getWorkbenchDeviceAliasIndex(devices)
  const cached = catalogs.get(directory)
  if (
    cached?.items === items &&
    cached.aliases === aliases &&
    cached.customTaskLabel === customTaskLabel
  )
    return cached
  const index = indexSchedules(directory, items, devices, aliases, customTaskLabel)
  catalogs.set(directory, index)
  return index
}

interface ScheduleTarget {
  group: ScheduleGroup
  owner?: ScheduleOwner
  previousDevice?: number
}

function createScheduleResolver(
  directory: ScheduleDirectory,
  devices: DeviceInfo[],
  aliases: ReturnType<typeof getWorkbenchDeviceAliasIndex>,
  customTaskLabel: string
) {
  const local = devices.findIndex(device => device.device_type === 'local')
  const position = (id: string) =>
    isLocalWorkbenchDeviceAlias(id) ? local : aliases.get(id.trim())
  const deviceKey = (id: string, index: number | undefined) =>
    index === undefined ? id : (devices[index]?.device_id ?? id)
  const groups = new Map<string, ScheduleGroup>()
  const byOwner = new Map<string, ScheduleTarget>()
  const byRole = new Map<string, ScheduleTarget | null>()
  for (const [key, member] of directory.members) {
    const index = position(member.deviceId)
    if (index === null || member.userId !== directory.userId) continue
    const deviceId = deviceKey(member.deviceId, index)
    const group = { key, name: member.name, items: [] }
    const target = { group, owner: member }
    groups.set(key, group)
    byOwner.set(scheduleOwnerKey({ roleId: member.roleId, deviceId }), target)
    byRole.set(member.roleId, byRole.has(member.roleId) ? null : target)
  }
  const custom: ScheduleTarget = { group: { key: 'task', name: customTaskLabel, items: [] } }
  groups.set(custom.group.key, custom.group)

  function resolve(item: Automation): ScheduleTarget | undefined {
    const request = item.taskRequest
    const owner = request?.standInOwner
    if (!owner) return request?.standInCalendar ? undefined : custom
    if (owner.userId !== directory.userId || !item.sourceDeviceId) return
    const source = position(item.sourceDeviceId)
    if (source === null) return
    const deviceId = deviceKey(item.sourceDeviceId, source)
    const exact = byOwner.get(scheduleOwnerKey({ roleId: owner.roleId, deviceId }))
    // Runtime-created schedules can omit the saved device only on the bound executor.
    if (!request.deviceId) return exact
    if (source === undefined || source < 0) return
    const matches = (id: string) => {
      const other = position(id)
      return (
        other != null &&
        other >= 0 &&
        workbenchDevicesShareRuntimeIdentity(devices[source], devices[other])
      )
    }
    if (!matches(request.deviceId)) return
    if (exact) return exact
    // Only a unique role can claim a verified schedule on a previous device.
    const target = byRole.get(owner.roleId)
    if (!target?.owner || !request.standInCalendar) return
    if (matches(target.owner.deviceId)) return target
    return {
      group: target.group,
      owner: { ...target.owner, deviceId: item.sourceDeviceId },
      previousDevice: source,
    }
  }
  return { groups, resolve }
}

function indexSchedules(
  directory: ScheduleDirectory,
  items: Automation[],
  devices: DeviceInfo[],
  aliases: ReturnType<typeof getWorkbenchDeviceAliasIndex>,
  customTaskLabel: string
) {
  const { groups, resolve } = createScheduleResolver(directory, devices, aliases, customTaskLabel)
  const visible = new Map<string, ScheduleTarget>()
  const previousDevices = new Set<number>()
  for (const item of items) {
    const target = resolve(item)
    if (!target) continue
    target.group.items.push(item)
    visible.set(scheduleItemKey(item), target)
    if (target.previousDevice !== undefined) previousDevices.add(target.previousDevice)
  }
  let names = new Map<number, string>()
  function previousLabel(key: string, deviceNames: ReadonlyMap<number, string>) {
    const target = visible.get(key)
    if (target?.previousDevice === undefined || !target.owner) return
    return `${target.owner.name} · ${deviceNames.get(target.previousDevice)}`
  }
  return {
    items,
    aliases,
    customTaskLabel,
    groups,
    // A status-only change must not re-render all rows just to refresh a device label.
    deviceNames(current: DeviceInfo[], currentDeviceLabel: string): ReadonlyMap<number, string> {
      let next = names
      for (const index of previousDevices) {
        const device = current[index]
        const name = getWorkbenchDeviceDisplayName(device, device.device_id, currentDeviceLabel)
        if (names.get(index) === name) continue
        if (next === names) next = new Map(names)
        next.set(index, name)
      }
      names = next
      return names
    },
    previousLabel,
    targetFor(item: Automation, deviceNames: ReadonlyMap<number, string>) {
      const key = scheduleItemKey(item)
      const target = visible.get(key)
      if (!target || target.group !== resolve(item)?.group) return
      const name = previousLabel(key, deviceNames)
      if (!name || !target.owner) return target
      return { ...target, owner: { ...target.owner, name } }
    },
  }
}

export type ScheduleIndex = ReturnType<typeof indexSchedules>

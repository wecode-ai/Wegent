import { findWorkbenchDevice, isLocalWorkbenchDeviceAlias } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { Automation, AutomationAddress } from '@/types/automation'
import { scheduleOwnerKey, type ScheduleDirectory } from './contract'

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

/** Keep the sidebar's order. A role ID alone is not unique across devices. */
export function indexSchedules(
  directory: ScheduleDirectory,
  devices: DeviceInfo[],
  items: Automation[],
  customTaskLabel: string
) {
  const local = devices.find(device => device.device_type === 'local')
  const canonical = (id: string) =>
    isLocalWorkbenchDeviceAlias(id)
      ? local?.device_id
      : (findWorkbenchDevice(devices, id)?.device_id ?? id)
  const groups = new Map<string, ScheduleGroup>()
  const byOwner = new Map<string, ScheduleGroup>()
  for (const [key, member] of directory.members) {
    const deviceId = canonical(member.deviceId)
    if (!deviceId || member.userId !== directory.userId) continue
    const group = { key, name: member.name, items: [] }
    groups.set(key, group)
    byOwner.set(scheduleOwnerKey({ roleId: member.roleId, deviceId }), group)
  }
  const custom: ScheduleGroup = { key: 'task', name: customTaskLabel, items: [] }
  groups.set(custom.key, custom)

  function resolveGroup(item: Automation) {
    const request = item.taskRequest
    const owner = request?.standInOwner
    if (!owner) return request?.standInCalendar ? undefined : custom
    if (owner.userId !== directory.userId) return
    // Some executor-created schedules only carry a role. Bind these to the
    // runtime that returned the item, never to the currently selected assistant.
    const deviceId = canonical(item.sourceDeviceId)
    if (!deviceId || (request.deviceId && canonical(request.deviceId) !== deviceId)) return
    return byOwner.get(scheduleOwnerKey({ roleId: owner.roleId, deviceId }))
  }

  const visible = new Map<string, ScheduleGroup>()
  for (const item of items) {
    const group = resolveGroup(item)
    if (!group) continue
    group.items.push(item)
    visible.set(scheduleItemKey(item), group)
  }
  return {
    groups,
    groupFor(item: Automation) {
      const group = visible.get(scheduleItemKey(item))
      return group && group === resolveGroup(item) ? group : undefined
    },
  }
}

export type ScheduleIndex = ReturnType<typeof indexSchedules>

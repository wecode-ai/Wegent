import { isPersonalStandInConversation } from '@/lib/runtime-task-visibility'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'

/** One current direct conversation per device and role, in runtime list order. */
export function createStandInDirectChats<
  T extends {
    address: RuntimeTaskAddress
    task: Pick<RuntimeTaskAddress, 'taskId' | 'runtimeHandle'>
  },
>(devices: DeviceInfo[], userId: number) {
  const aliases = getUnambiguousWorkbenchDeviceAliases(devices)
  const canonical = (device: string) => aliases.get(device) ?? device
  const byDevice = new Map<string, Map<string, T>>()
  return {
    canonical,
    isKnownDevice: (device: string) => aliases.has(device),
    byDevice,
    add(item: T) {
      const origin = item.task.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (
        origin?.userId !== userId ||
        origin.conversationScope != null ||
        !isPersonalStandInConversation(item.task)
      )
        return false
      const device = canonical(item.address.deviceId)
      const roles = byDevice.get(device) ?? new Map<string, T>()
      const role = typeof origin.standInId === 'string' ? origin.standInId : '@primary'
      if (roles.has(role)) return false
      roles.set(role, item)
      byDevice.set(device, roles)
      return true
    },
    findConversation(device?: string, roleId = '@primary') {
      return device ? byDevice.get(canonical(device))?.get(roleId) : undefined
    },
  }
}

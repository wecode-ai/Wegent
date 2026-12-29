import { isRemoteTaskDevice, isUsableDevice } from '@/lib/device-capabilities'
import { findNativeLocalWorkbenchDevice, findWorkbenchDevice } from '@/lib/workbench-device'
import type { DeviceInfo, InstalledPlugin } from '@/types/api'

// The registration shown in Cloud Work may have a different address from native IPC.
// Keep the selected registration pinned even when discovery replaces or drops a row.
export function managementDirectory(devices: DeviceInfo[]) {
  const byId = new Map<string, DeviceInfo>()
  const local = devices.find(device => device.device_type === 'local' && device.id === 0)
  const native = findNativeLocalWorkbenchDevice(devices, local?.device_id)
  for (const device of devices) {
    if (device === local || isRemoteTaskDevice(device)) byId.set(device.device_id, device)
  }
  function registrationTarget(registration: DeviceInfo) {
    if (
      (registration.device_type === 'app' || registration.device_type === 'local') &&
      local?.runtime_instance_id &&
      registration.runtime_instance_id === local.runtime_instance_id
    )
      return local
    return registration
  }
  const localDeviceId = native?.device_id ?? ''
  function access(selection: DeviceInfo) {
    const current = byId.get(selection.device_id)
    if (!current && selection.device_type === 'app' && !isRemoteTaskDevice(selection))
      return 'restricted'
    if (!current || current.id !== selection.id || current.device_type !== selection.device_type)
      return 'unavailable'
    if (!isUsableDevice(current)) return 'offline'
    const resolved = findWorkbenchDevice(devices, current.device_id)
    if (
      !resolved ||
      resolved.device_id !== current.device_id ||
      resolved.id !== current.id ||
      resolved.runtime_instance_id !== current.runtime_instance_id ||
      resolved.device_type !== current.device_type
    )
      return 'unavailable'
    if (current === native) return 'local'
    if (!isRemoteTaskDevice(current)) return 'unavailable'
    return current.device_type === 'app' ? 'peer' : 'remote'
  }
  return { byId, initial: local, registrationTarget, localDeviceId, access }
}

// The installed endpoint may include receipts for every device owned by this account.
export function receiptState(plugin: InstalledPlugin, deviceId: string) {
  const receipt = plugin.status.devices?.find(row => row.deviceId === deviceId)
  return deviceReceiptState(plugin, receipt)
}

export function deviceReceiptState(
  plugin: InstalledPlugin,
  receipt: NonNullable<InstalledPlugin['status']['devices']>[number] | undefined
) {
  if (!receipt) return 'unknown'
  if (
    receipt.state === 'installed' &&
    plugin.spec.releaseId != null &&
    (receipt.desiredReleaseId !== plugin.spec.releaseId ||
      receipt.actualReleaseId !== plugin.spec.releaseId)
  )
    return 'outdated'
  return receipt.state
}

export function pluginName(plugin: InstalledPlugin) {
  return plugin.spec.displayName || plugin.spec.source.pluginKey
}

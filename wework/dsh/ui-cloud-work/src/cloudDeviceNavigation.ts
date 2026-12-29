import { useSyncExternalStore } from 'react'
import type { DeviceInfo } from '@/types/api'

// One transient handoff per window, including while the route is lazy-loading.
// Device identifiers never become part of a URL or a persisted workspace tab.
interface DeviceRequest {
  serviceKey: string
  deviceId: string
  instance?: string | null
}

let pending: DeviceRequest | undefined
const inactive = () => () => {}
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function requestCloudDevice(serviceKey: string, device: DeviceInfo) {
  pending = {
    serviceKey,
    deviceId:
      device.device_type === 'app'
        ? device.execution_target_id || device.device_id
        : device.device_id,
    instance:
      device.device_type === 'local' || device.device_type === 'app'
        ? device.runtime_instance_id
        : undefined,
  }
  for (const listener of listeners) listener()
}

export function useCloudDeviceRequest(serviceKey?: string) {
  return useSyncExternalStore(serviceKey ? subscribe : inactive, () =>
    pending?.serviceKey === serviceKey ? pending : undefined
  )
}

export function finishCloudDeviceRequest(request: DeviceRequest) {
  if (request !== pending) return
  pending = undefined
  for (const listener of listeners) listener()
}

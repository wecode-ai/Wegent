import { useCallback, useSyncExternalStore } from 'react'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'
import type { DeviceInfo } from '@/types/api'

export function cloudDeviceScope(connection: CloudConnectionContextValue) {
  return connection.isConnected && connection.status === 'connected'
    ? connection.serviceKey
    : undefined
}

// One transient handoff per window, including while the route is lazy-loading.
// Device identifiers never become part of a URL or a persisted workspace tab.
interface DeviceRequest {
  serviceKey: string
  deviceId: string
  catalog: 'computers' | 'devices'
  instance?: string | null
}

let pending: DeviceRequest | undefined
// Only the foreground Cloud Work page registers a selection. Paginating or
// filtering that page updates the open device list without touching task state.
type ActivePage = {
  serviceKey: string
  deviceId?: string
  instance?: string | null
  notify: () => void
}
let activePage: ActivePage | undefined
const observers = new Set<() => void>()
function subscribe(listener: () => void) {
  observers.add(listener)
  return () => observers.delete(listener)
}
function publish(page?: ActivePage) {
  activePage = page
  for (const observer of observers) observer()
}

export function useActiveCloudDevice(serviceKey: string) {
  return useSyncExternalStore(subscribe, () =>
    activePage?.serviceKey === serviceKey ? activePage : undefined
  )
}

export function matchesCloudDevice(device: DeviceInfo, current?: ActivePage) {
  if (!current?.deviceId) return false
  if (device.device_id === current.deviceId) return true
  if (device.device_type !== 'app' && device.device_type !== 'local') return false
  return (
    device.execution_target_id === current.deviceId ||
    Boolean(current.instance && current.instance === device.runtime_instance_id)
  )
}

export function requestCloudDevice(serviceKey: string, device: DeviceInfo) {
  const computer = device.device_type === 'local' || device.device_type === 'app'
  pending = {
    serviceKey,
    catalog: computer ? 'computers' : 'devices',
    deviceId:
      device.device_type === 'app'
        ? device.execution_target_id || device.device_id
        : device.device_id,
    instance: computer ? device.runtime_instance_id : undefined,
  }
  activePage?.notify()
}

export function useCloudDeviceRequest(serviceKey?: string, selected?: DeviceInfo) {
  const deviceId = selected?.device_id
  const instance = selected?.runtime_instance_id
  const register = useCallback(
    (notify: () => void) => {
      if (!serviceKey) return () => {}
      const page = { serviceKey, deviceId, instance, notify }
      publish(page)
      return () => {
        if (activePage === page) publish()
      }
    },
    [serviceKey, deviceId, instance]
  )
  return useSyncExternalStore(register, () =>
    pending?.serviceKey === serviceKey ? pending : undefined
  )
}

export function finishCloudDeviceRequest(request: DeviceRequest) {
  if (request !== pending) return
  pending = undefined
  activePage?.notify()
}

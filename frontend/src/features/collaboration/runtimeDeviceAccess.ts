import type { DeviceInfo } from '@wegent/chat-core/execution-project'
import type { SharedWorkspaceRuntimeApi } from '@wegent/collaboration'

type Access = 'allowed' | 'app-local-only'

function deviceIndex(devices: DeviceInfo[]) {
  const index = new Map<string, Access>()
  function add(id: string | null | undefined, local: boolean) {
    if (id && !index.has(id)) index.set(id, local ? 'app-local-only' : 'allowed')
  }
  // Direct identities take precedence over aliases, then retain catalog order.
  for (const device of devices) {
    add(device.device_id, device.device_type === 'app')
    add(String(device.id), device.device_type === 'app')
  }
  for (const device of devices) {
    for (const route of device.runtime_routes ?? []) {
      const local = (route.device_type ?? device.device_type) === 'app'
      add(route.device_id, local)
      add(route.runtime_device_id, local)
    }
    add(device.app_device_id, true)
    add(device.socket_device_id, device.device_type === 'app')
  }
  return index
}

/** Coalesce simultaneous card checks, without retaining a stale device catalog. */
export function createBrowserRuntimeDeviceAccess(
  readDevices: () => Promise<DeviceInfo[]>
): NonNullable<SharedWorkspaceRuntimeApi['checkDeviceAccess']> {
  let pending: Promise<Map<string, Access>> | undefined
  return async deviceIds => {
    pending ??= readDevices()
      .then(deviceIndex)
      .finally(() => {
        pending = undefined
      })
    const index = await pending
    return Object.fromEntries(deviceIds.map(id => [id, index.get(id) ?? 'unavailable']))
  }
}

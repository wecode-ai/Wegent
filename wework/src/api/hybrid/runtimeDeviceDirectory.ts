import {
  createWorkbenchDeviceResolver,
  getWorkbenchDeviceIds,
  LOCAL_WORKBENCH_DEVICE_ALIAS,
  resolveLocalWorkbenchDeviceId,
  workbenchDevicesShareRuntimeIdentity,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/devices'

/** One strict alias resolver for the current IPC and cloud device snapshots. */
export function indexRuntimeDevices(
  local: DeviceInfo[],
  cloud: DeviceInfo[],
  registrations: DeviceInfo[]
) {
  const localRegistrations = registrations.filter(device =>
    local.some(native => workbenchDevicesShareRuntimeIdentity(native, device))
  )
  const localSources = [...local, ...localRegistrations]
  const resolver = createWorkbenchDeviceResolver([...localSources, ...cloud])
  const localId = resolveLocalWorkbenchDeviceId(local, LOCAL_WORKBENCH_DEVICE_ALIAS)
  return {
    localRegistrations,
    localAliases: new Set(localSources.flatMap(getWorkbenchDeviceIds)),
    cloudApps: new Set(
      cloud.filter(device => device.device_type === 'app').map(device => device.device_id)
    ),
    resolveLocal: createWorkbenchDeviceResolver(local).resolve,
    resolve(deviceId: string) {
      if (deviceId !== LOCAL_WORKBENCH_DEVICE_ALIAS) return resolver.resolve(deviceId)
      return local.length && localId ? resolver.resolve(localId) : null
    },
  }
}

import { ActiveDeviceResources } from '@/features/device-management/deviceAccountSource'
import { useContext, useMemo } from 'react'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { isDeviceReachable } from '@/features/device-management/useDeviceSections'
import {
  usePluginDeviceSelection,
  useDeviceDirectoryRefresh,
} from '@/features/device-management/usePluginDeviceSelection'
import { createDeviceSkills } from './deviceSkills'

// The marketplace already owns the local inventory, including project skills and receipts.
export function useSkillDevice(localProject?: string) {
  const { target, device, access } = usePluginDeviceSelection()
  const { refreshing, refresh, failed } = useDeviceDirectoryRefresh(target)
  const { services } = useWorkbench()
  const projectPath = access === 'local' ? (localProject ?? '') : ''
  const remote = !!target && target.device_type !== 'local'
  const load = remote || localProject !== undefined
  const deviceId = device?.device_id
  const active = useContext(ActiveDeviceResources)
  const peer =
    access === 'peer' && active && active.deviceId === deviceId ? active.inventory : undefined
  const resourceKey = JSON.stringify([
    deviceId,
    device?.id,
    device?.runtime_instance_id,
    access,
    projectPath,
  ])
  const resource = useMemo(
    () =>
      load && deviceId && isDeviceReachable(access)
        ? createDeviceSkills(
            services,
            deviceId,
            access,
            projectPath,
            resourceKey,
            peer?.readDeviceCatalog
          )
        : undefined,
    [load, services, deviceId, access, projectPath, resourceKey, peer]
  )
  const refreshDevice = async () => {
    const before = resource?.getSnapshot()
    await refresh()
    if (
      resource?.hasSubscribers() &&
      before === resource.getSnapshot() &&
      before?.status !== 'loading' &&
      !before?.data?.writing
    ) {
      peer?.refresh()
      await resource.reload()
    }
  }

  return {
    device,
    remote,
    access,
    projectPath,
    resource,
    resourceKey,
    refreshing,
    failed,
    refreshDevice,
  }
}

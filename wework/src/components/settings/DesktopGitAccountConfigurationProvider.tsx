import { useContext, useMemo, type ReactNode } from 'react'
import { GitAccountConfigurationProvider } from '@wegent/collaboration/controls'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { WorkbenchContext } from '@/features/workbench/workbenchContexts'
import { openExternalUrl } from '@/lib/external-links'
import { findWorkbenchDevice } from '@/lib/workbench-device'

export function DesktopGitAccountConfigurationProvider({
  children,
  deviceId,
  conversation = false,
}: {
  children: ReactNode
  deviceId?: string
  conversation?: boolean
}) {
  const cloud = useOptionalCloudConnection()
  const workbench = useContext(WorkbenchContext)
  const targetDeviceId =
    deviceId ?? (conversation ? workbench?.state.currentRuntimeTask?.deviceId : undefined)
  const devices = workbench?.state.devices
  const { isConnected, webUrl } = cloud
  const configuration = useMemo(() => {
    if (!isConnected) return null
    const canConfigureDevice = (id: string) => {
      const device = findWorkbenchDevice(devices ?? [], id)
      return Boolean(
        device?.bind_shell === 'claudecode' &&
        (device.device_type === 'remote' || device.device_type === 'cloud')
      )
    }
    if ((conversation || deviceId) && !(targetDeviceId && canConfigureDevice(targetDeviceId))) {
      return null
    }
    return {
      baseUrl: webUrl,
      openUrl: (url: string) => openExternalUrl(url, { source: 'git-access-recovery' }),
      canConfigureDevice,
    }
  }, [conversation, deviceId, devices, isConnected, targetDeviceId, webUrl])

  return (
    <GitAccountConfigurationProvider value={configuration}>
      {children}
    </GitAccountConfigurationProvider>
  )
}

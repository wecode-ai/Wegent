import { createSettingsDeviceApi } from '@/components/settings/settings-cloud-api'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { isRemoteDevice } from '@/lib/device-capabilities'
import type { DeviceInfo } from '@/types/api'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useMemo } from 'react'
import { normalizePath } from './device-folder-path'
import { dockerProjectsDirectory } from './docker-project-storage'

export interface ProjectHome {
  defaultPath: string
  dockerHome?: string
}

export function useProjectHome(
  device: DeviceInfo | null,
  getHome: (deviceId: string) => Promise<string>,
  success?: (home: ProjectHome) => void
) {
  const { apiBaseUrl, isConnected, token } = useOptionalCloudConnection()
  const deviceId = device?.device_id ?? ''
  const remote = Boolean(device && isRemoteDevice(device))
  return useMemo(
    () =>
      createAsyncResource<ProjectHome>(
        deviceId,
        async signal => {
          await Promise.resolve()
          signal.throwIfAborted()
          if (!remote) return { defaultPath: normalizePath(await getHome(deviceId)) }
          const response = await createSettingsDeviceApi({
            apiBaseUrl,
            isConnected,
            token,
          }).executeCommand(deviceId, {
            command_key: 'project_home',
            timeout_seconds: 10,
            max_output_bytes: 4096,
          })
          const output = typeof response.stdout === 'string' ? response.stdout.trim() : ''
          const match = /^(docker|process):(.+)$/.exec(output)
          if (!response.success || response.stdout_truncated || !match)
            throw new Error('Device storage check failed')
          const home = normalizePath(match[2])
          return match[1] === 'docker'
            ? { defaultPath: dockerProjectsDirectory(home), dockerHome: home }
            : { defaultPath: home }
        },
        { success, refreshOnSubscribe: true }
      ),
    [apiBaseUrl, isConnected, token, deviceId, remote, getHome, success]
  )
}

import { useCallback } from 'react'
import { composerApps } from '@/domain/composerApps'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { LocalRuntime } from '@/services/localRuntime'
import type {
  RuntimeTaskAddress,
  RuntimeDeviceWorkspace,
  RuntimeUploadAsset,
} from '@/types/runtime'
import { messageFrom } from './mobileRuntimeHelpers'

export function useComposerResources(
  api: RuntimeApi,
  local: LocalRuntime | undefined,
  address: RuntimeTaskAddress | null,
  selectedWorkspace: RuntimeDeviceWorkspace | null,
  deviceId: string | null,
  setError: (error: string | null) => void
) {
  const uploadAttachment = useCallback(
    async (asset: RuntimeUploadAsset) => {
      try {
        setError(null)
        if (!deviceId) throw new Error('请先选择在线 Executor')
        return await api.uploadAttachment(asset, deviceId)
      } catch (cause) {
        setError(messageFrom(cause))
        throw cause
      }
    },
    [api, deviceId]
  )

  const loadComposerApps = useCallback(async () => {
    if (!deviceId) throw new Error('请先选择在线 Executor')
    if (local?.ownsDevice(deviceId))
      return api.listLocalComposerApps(
        address ?? {
          deviceId,
          scope: 'workspace',
          workspacePath: selectedWorkspace?.workspacePath ?? null,
        }
      )
    const installedPlugins = await api.listInstalledPlugins(deviceId)
    return composerApps(installedPlugins)
  }, [api, local, address, deviceId, selectedWorkspace])

  return { uploadAttachment, loadComposerApps }
}

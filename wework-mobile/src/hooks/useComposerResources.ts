import * as Crypto from 'expo-crypto'
import { mobileFollowUp } from './mobileFollowUp'
import { useCallback, useMemo, type RefObject } from 'react'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import { composerApps } from '@/domain/composerApps'
import { selectedOnlineDeviceId } from '@/domain/deviceOrdering'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { LocalRuntime } from '@/services/localRuntime'
import type {
  DeviceInfo,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  RuntimeDeviceWorkspace,
  RuntimeUploadAsset,
} from '@/types/runtime'
import { messageFrom } from './mobileRuntimeHelpers'

export function useComposerResources(
  api: RuntimeApi,
  local: LocalRuntime | undefined,
  currentAddressRef: RefObject<RuntimeTaskAddress | null>,
  devicesRef: RefObject<DeviceInfo[]>,
  selectedWorkspace: RuntimeDeviceWorkspace | null,
  selectedDeviceId: string | null,
  setError: (error: string | null) => void,
  runningAddress: RuntimeTaskAddress | null,
  runtime: string | undefined,
  modelSelection: ModelSelectionConfig | null,
  behavior: import('../../../packages/collaboration/src/composer/composerInputTypes').ComposerFollowUpBehavior
) {
  const uploadAttachment = useCallback(
    async (asset: RuntimeUploadAsset) => {
      try {
        setError(null)
        return await api.uploadAttachment(
          asset,
          currentAddressRef.current?.deviceId ??
            worktreeWorkspaceDeviceId(selectedWorkspace) ??
            selectedDeviceId ??
            undefined
        )
      } catch (cause) {
        setError(messageFrom(cause))
        throw cause
      }
    },
    [api, selectedDeviceId, selectedWorkspace]
  )

  const loadComposerApps = useCallback(async () => {
    const deviceId =
      currentAddressRef.current?.deviceId ??
      worktreeWorkspaceDeviceId(selectedWorkspace) ??
      selectedDeviceId ??
      selectedOnlineDeviceId(devicesRef.current, null)
    if (!deviceId) throw new Error('请先选择在线 Executor')
    if (local?.ownsDevice(deviceId))
      return api.listLocalComposerApps(
        currentAddressRef.current ?? {
          deviceId,
          scope: 'workspace',
          workspacePath: selectedWorkspace?.workspacePath ?? null,
        }
      )
    const installedPlugins = await api.listInstalledPlugins(deviceId)
    return composerApps(installedPlugins)
  }, [api, local, selectedDeviceId, selectedWorkspace])

  const followUp = useMemo(
    () =>
      runningAddress
        ? {
            behavior,
            ...mobileFollowUp(
              api,
              runningAddress,
              currentAddressRef,
              runtime,
              modelSelection,
              Crypto.randomUUID
            ),
          }
        : undefined,
    [api, runningAddress, currentAddressRef, runtime, modelSelection, behavior]
  )
  return { uploadAttachment, loadComposerApps, followUp }
}

import { useCallback } from 'react'
import { mobileCreatableDevices, selectedOnlineDeviceId } from '@/domain/deviceOrdering'
import { isPhoneLocalDeviceId, type LocalRuntime } from '@/services/localRuntime'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  RuntimeCommandApprovalMode,
  RuntimePermissionMode,
} from '@/services/runtimePermissionPreference'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/runtime'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import { useDeviceModels } from './useDeviceModels'

interface MobileModelsOptions {
  api: RuntimeApi
  devices: DeviceInfo[]
  address: RuntimeTaskAddress | null
  task?: RuntimeTaskSummary | null
  selectedDeviceId: string | null
  selectedWorkspace?: RuntimeDeviceWorkspace | null
  cloudModels: UnifiedModel[]
  backendIdentity: string | null
  local?: LocalRuntime
  permissionMode: RuntimePermissionMode
  commandApproval?: RuntimeCommandApprovalMode
}

export function mobileModelTarget({
  address,
  devices,
  selectedDeviceId,
  selectedWorkspace = null,
}: Pick<MobileModelsOptions, 'address' | 'devices' | 'selectedDeviceId' | 'selectedWorkspace'>) {
  const deviceId =
    address?.deviceId ??
    worktreeWorkspaceDeviceId(selectedWorkspace) ??
    selectedOnlineDeviceId(mobileCreatableDevices(devices), selectedDeviceId) ??
    selectedDeviceId
  const device = devices.find(device => device.device_id === deviceId)
  const isPhoneLocal =
    device?.device_type === 'local' || isPhoneLocalDeviceId(deviceId ?? undefined)
  return { deviceId, device, isPhoneLocal }
}

export function useMobileModels(options: MobileModelsOptions, target = mobileModelTarget(options)) {
  const {
    api,
    address,
    task,
    cloudModels,
    backendIdentity,
    local,
    permissionMode,
    commandApproval,
  } = options
  const { device, deviceId, isPhoneLocal } = target
  const models = useDeviceModels(
    api,
    device,
    cloudModels,
    backendIdentity,
    local?.status.generation,
    {
      address,
      task,
      autoLoad:
        Boolean(device && device.status !== 'offline') &&
        (!local?.ownsDevice(deviceId ?? undefined) || local?.status.state === 'running'),
    }
  )
  const loadLocalModels = useCallback(
    () => models.loadDeviceModels(local?.device(), true),
    [models.loadDeviceModels, local]
  )
  const modelSelection = models.modelSelection
    ? (() => {
        const { commandApproval: _inheritedCommandApproval, ...baseOptions } =
          models.modelSelection.options ?? {}
        return {
          ...models.modelSelection,
          options: {
            ...baseOptions,
            permissionMode,
            ...(permissionMode === 'full-access' &&
            Boolean(device) &&
            !isPhoneLocal &&
            commandApproval
              ? { commandApproval }
              : {}),
          },
        }
      })()
    : null
  return { ...models, loadLocalModels, modelSelection, device, deviceId }
}
